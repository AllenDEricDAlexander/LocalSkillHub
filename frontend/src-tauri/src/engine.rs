//! A single bundled worker per open workspace. No listening socket or user shell.
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use tokio::sync::oneshot;

pub type Response = Result<Value, String>;
type Sender = oneshot::Sender<Response>;
pub type Receiver = oneshot::Receiver<Response>;

#[derive(Deserialize)]
struct Reply {
    id: u64,
    result: Option<Value>,
    error: Option<String>,
}

#[derive(Default)]
struct Pending {
    requests: HashMap<u64, Sender>,
    closed: bool,
}

impl Pending {
    fn finish(&mut self, reply: Reply) -> Result<(), String> {
        let sender = self.requests.remove(&reply.id).ok_or("请求序号无效")?;
        let response = match reply.error {
            Some(message) => Err(message),
            None => Ok(reply.result.unwrap_or(Value::Null)),
        };
        // Closing a dialog may discard a pending result. Never replay a write.
        let _ = sender.send(response);
        Ok(())
    }

    fn close(&mut self, reason: &str) {
        self.closed = true;
        for (_, sender) in self.requests.drain() {
            let _ = sender.send(Err(reason.to_owned()));
        }
    }
}

fn collect(reader: impl BufRead, pending: &Mutex<Pending>) -> Result<(), String> {
    for line in reader.lines() {
        let line = line.map_err(|err| format!("读取本地引擎失败，{err}"))?;
        let reply = serde_json::from_str(&line).map_err(|_| "本地引擎返回了无效数据")?;
        pending.lock().unwrap().finish(reply)?;
    }
    Ok(())
}

pub struct Engine {
    next_id: u64,
    input: ChildStdin,
    pending: Arc<Mutex<Pending>>,
    reader: thread::JoinHandle<()>,
}

fn executable() -> Result<PathBuf, String> {
    // Never resolve an executable from the selected library or PATH.
    let exe = std::env::current_exe().map_err(|err| err.to_string())?;
    let dir = exe.parent().ok_or("缺少应用程序目录")?;
    #[cfg(target_os = "macos")]
    let path = if dir.ends_with("Contents/MacOS") {
        dir.join("../Resources/engine/localskillhub-engine")
    } else {
        dir.join("engine/localskillhub-engine")
    };
    #[cfg(not(target_os = "macos"))]
    let path = dir.join(format!(
        "localskillhub-engine{}",
        std::env::consts::EXE_SUFFIX
    ));
    Ok(path)
}

pub fn cli(identifier: &str) -> Result<i32, String> {
    // Inherit the caller's working directory and streams for --file and pipes.
    let status = Command::new(executable()?)
        .arg("--cli")
        .args(std::env::args_os().skip(2))
        .env_remove("PYTHONHOME")
        .env_remove("PYTHONPATH")
        .env("PYTHONUTF8", "1")
        .env("LOCALSKILLHUB_APP_ID", identifier)
        .status()
        .map_err(|err| format!("无法启动内置 CLI，{err}"))?;
    Ok(status.code().unwrap_or(1))
}

impl Engine {
    pub fn start(root: &Path) -> Result<Self, String> {
        Self::spawn(executable()?, root)
    }

    fn spawn(path: PathBuf, root: &Path) -> Result<Self, String> {
        let mut command = Command::new(&path);
        command
            .arg("--root")
            .arg(root)
            .current_dir(path.parent().ok_or("缺少引擎路径")?)
            .env_remove("PYTHONHOME")
            .env_remove("PYTHONPATH")
            .env("PYTHONUTF8", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        let mut child = command
            .spawn()
            .map_err(|err| format!("无法启动内置引擎，{err}"))?;
        let input = child.stdin.take().expect("piped stdin");
        let output = child.stdout.take().expect("piped stdout");
        let pending = Arc::new(Mutex::new(Pending::default()));
        let responses = Arc::clone(&pending);
        let reader = thread::spawn(move || {
            let result = collect(BufReader::new(output), &responses);
            let reason = result
                .err()
                .unwrap_or_else(|| "本地引擎已退出，请刷新并核对操作结果".into());
            responses.lock().unwrap().close(&reason);
            let _ = child.wait();
        });
        Ok(Self {
            next_id: 0,
            input,
            pending,
            reader,
        })
    }

    pub fn closed(&self) -> bool {
        self.pending.lock().unwrap().closed
    }

    pub fn busy(&self) -> bool {
        !self.pending.lock().unwrap().requests.is_empty()
    }

    pub fn send(&mut self, operation: &str, data: Value) -> Result<Receiver, String> {
        self.next_id += 1;
        let id = self.next_id;
        let mut bytes =
            serde_json::to_vec(&json!({ "id": id, "operation": operation, "data": data }))
                .map_err(|e| e.to_string())?;
        bytes.push(b'\n');
        let (sender, receiver) = oneshot::channel();
        {
            let mut pending = self.pending.lock().unwrap();
            if pending.closed {
                return Err("本地引擎已退出，请刷新资源库".into());
            }
            pending.requests.insert(id, sender);
        }
        if self
            .input
            .write_all(&bytes)
            .and_then(|_| self.input.flush())
            .is_err()
        {
            self.pending
                .lock()
                .unwrap()
                .close("写入本地引擎失败，请刷新并核对操作结果");
        }
        Ok(receiver)
    }

    // EOF stops intake. The worker finishes already accepted writes before it
    // exits and the reader reaps the process, including the frozen runtime.
    pub fn shutdown(self) {
        drop(self.input);
        let _ = self.reader.join();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frozen_worker_saves_and_reads_a_temporary_skill() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("binaries");
        #[cfg(target_os = "macos")]
        let binary = dir.join("localskillhub-engine/localskillhub-engine");
        #[cfg(not(target_os = "macos"))]
        let binary = dir.join(format!(
            "localskillhub-engine-{}{}",
            env!("TAURI_ENV_TARGET_TRIPLE"),
            std::env::consts::EXE_SUFFIX
        ));
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("测试 资源库");
        std::fs::create_dir_all(root.join("targets")).unwrap();
        std::fs::create_dir_all(root.join("library")).unwrap();
        std::fs::write(
            root.join("targets/global.toml"),
            "[assignments]\ncodex=[]\nclaude=[]\n",
        )
        .unwrap();
        let mut engine = Engine::spawn(binary, &root).unwrap();
        let content = "---\nname: demo\ndescription: Example\n---\n保留正文。\n";
        let created = engine
            .send(
                "asset_save",
                json!({
                    "kind":"skill", "slug":"demo","content":content
                }),
            )
            .unwrap()
            .blocking_recv()
            .unwrap()
            .unwrap();
        let update = engine
            .send(
                "asset_labels",
                json!({
                    "asset_id":"skill/demo", "category":"设计", "tags":["UI"],
                    "summary":"检查布局", "updated_at":created["updated_at"]
                }),
            )
            .unwrap();
        let rejected = engine.send("unknown", json!({})).unwrap();
        assert!(rejected.blocking_recv().unwrap().is_err());
        assert_eq!(
            update.blocking_recv().unwrap().unwrap()["tags"],
            json!(["UI"])
        );
        let workspace = engine.send("workspace", json!({})).unwrap();
        engine.shutdown();
        let result = workspace.blocking_recv().unwrap().unwrap();
        assert_eq!(result["plan"], json!([]));
        assert_eq!(result["assets"][0]["summary"], "检查布局");
        assert_eq!(
            std::fs::read_to_string(root.join("library/skill/demo/demo/SKILL.md")).unwrap(),
            content
        );
    }

    #[test]
    fn routes_out_of_order_results_and_preserves_unicode() {
        let pending = Mutex::new(Pending::default());
        let (tx1, rx1) = oneshot::channel();
        let (tx2, rx2) = oneshot::channel();
        pending
            .lock()
            .unwrap()
            .requests
            .extend([(1, tx1), (2, tx2)]);
        let lines = "{\"id\":2,\"error\":\"无效路径\"}\n{\"id\":1,\"result\":{\"id\":\"设计\"}}\n";
        collect(lines.as_bytes(), &pending).unwrap();
        assert_eq!(rx1.blocking_recv().unwrap().unwrap(), json!({"id":"设计"}));
        assert_eq!(rx2.blocking_recv().unwrap().unwrap_err(), "无效路径");
    }

    #[test]
    fn malformed_reply_releases_waiters_without_replay() {
        let pending = Mutex::new(Pending::default());
        let (tx, rx) = oneshot::channel();
        pending.lock().unwrap().requests.insert(1, tx);
        let error = collect(b"invalid\n".as_slice(), &pending).unwrap_err();
        pending.lock().unwrap().close(&error);
        assert_eq!(rx.blocking_recv().unwrap(), Err(error));
    }
}
