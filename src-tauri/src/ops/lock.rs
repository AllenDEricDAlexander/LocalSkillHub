use fs2::FileExt;
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, LazyLock, Mutex};
use std::thread::{self, ThreadId};

use crate::catalog;

static REGISTRY: LazyLock<Mutex<HashMap<String, Arc<WorkspaceLock>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Default)]
struct State {
    owner: Option<ThreadId>,
    depth: usize,
    file: Option<File>,
    read_only_snapshot: bool,
}

pub struct WorkspaceLock {
    root: PathBuf,
    state: Mutex<State>,
    cvar: Condvar,
}

pub struct LockGuard<'a> {
    lock: &'a WorkspaceLock,
}

impl WorkspaceLock {
    pub fn for_root(root: &Path) -> Arc<Self> {
        let canonical = dunce::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        let key = if cfg!(windows) {
            canonical.to_string_lossy().to_ascii_lowercase()
        } else {
            canonical.to_string_lossy().to_string()
        };
        let mut reg = REGISTRY.lock().unwrap();
        reg.entry(key)
            .or_insert_with(|| {
                Arc::new(Self {
                    root: canonical,
                    state: Mutex::new(State::default()),
                    cvar: Condvar::new(),
                })
            })
            .clone()
    }

    pub fn acquire(&self) -> Result<LockGuard<'_>, String> {
        self.enter(false)
    }

    pub fn acquire_snapshot(&self) -> Result<LockGuard<'_>, String> {
        self.enter(true)
    }

    fn enter(&self, snapshot: bool) -> Result<LockGuard<'_>, String> {
        let me = thread::current().id();
        let mut state = self.state.lock().unwrap();
        while state.owner.is_some() && state.owner != Some(me) {
            state = self.cvar.wait(state).unwrap();
        }
        if state.depth == 0 {
            let root = catalog::check_root(&self.root)?;
            let local_dir = catalog::repo_path(&root, &[".local"])?;
            let lock_path = catalog::repo_path(&root, &[".local", "workspace.lock"])?;
            let file_opt = open_lock_file(&local_dir, &lock_path, snapshot)?;
            if let Some(ref f) = file_opt {
                validate_lock_file(&lock_path)?;
                f.lock_exclusive()
                    .map_err(|e| format!("无法锁定工作区：{e}"))?;
                validate_lock_file(&lock_path)?;
            }
            state.owner = Some(me);
            state.depth = 1;
            state.file = file_opt;
            state.read_only_snapshot = state.file.is_none();
        } else {
            if state.read_only_snapshot && !snapshot {
                return Err("只读工作区快照中不能写入资源".into());
            }
            state.depth += 1;
        }
        Ok(LockGuard { lock: self })
    }
}

impl Drop for LockGuard<'_> {
    fn drop(&mut self) {
        let mut state = self.lock.state.lock().unwrap();
        state.depth -= 1;
        if state.depth == 0 {
            if let Some(f) = state.file.take() {
                let _ = f.unlock();
            }
            state.owner = None;
            state.read_only_snapshot = false;
            self.lock.cvar.notify_one();
        }
    }
}

fn validate_lock_file(path: &Path) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        catalog::assert_real_path(parent, false)?;
    }
    let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if catalog::is_symlink_meta(&meta) || !meta.is_file() {
        return Err(format!("工作区锁必须使用独立的普通文件：{}", path.display()));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() > 1 {
            return Err(format!("工作区锁必须使用独立的普通文件：{}", path.display()));
        }
    }
    Ok(())
}

fn open_lock_file(local_dir: &Path, lock_path: &Path, snapshot: bool) -> Result<Option<File>, String> {
    match create_local_and_open(local_dir, lock_path) {
        Ok(f) => Ok(Some(f)),
        Err((is_perm, msg)) => {
            if !snapshot || !is_perm {
                return Err(msg);
            }
            if !lock_path.exists() {
                return Ok(None);
            }
            validate_lock_file(lock_path)?;
            let f = OpenOptions::new()
                .read(true)
                .open(lock_path)
                .map_err(|e| e.to_string())?;
            Ok(Some(f))
        }
    }
}

fn create_local_and_open(local_dir: &Path, lock_path: &Path) -> Result<File, (bool, String)> {
    if !local_dir.exists() {
        fs::create_dir(local_dir)
            .map_err(|e| (e.kind() == std::io::ErrorKind::PermissionDenied, e.to_string()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(local_dir, fs::Permissions::from_mode(0o700));
        }
    }
    catalog::require_directory(local_dir).map_err(|e| (false, e))?;
    let mut opts = OpenOptions::new();
    opts.read(true).write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(libc_o_nofollow());
    }
    match opts.open(lock_path) {
        Ok(f) => Ok(f),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            validate_lock_file(lock_path).map_err(|msg| (false, msg))?;
            let mut open_existing = OpenOptions::new();
            open_existing.read(true).write(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                open_existing.custom_flags(libc_o_nofollow());
            }
            open_existing
                .open(lock_path)
                .map_err(|err| (err.kind() == std::io::ErrorKind::PermissionDenied, err.to_string()))
        }
        Err(e) => Err((e.kind() == std::io::ErrorKind::PermissionDenied, e.to_string())),
    }
}

#[cfg(unix)]
const fn libc_o_nofollow() -> i32 {
    #[cfg(target_os = "macos")]
    {
        0x0100
    }
    #[cfg(target_os = "linux")]
    {
        0o400000
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        0
    }
}
