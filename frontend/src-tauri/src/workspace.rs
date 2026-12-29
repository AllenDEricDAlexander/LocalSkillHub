use crate::engine::{Engine, Receiver};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

const SELECT: &str =
    "尚未选择资源库，请选择含有 library 和 targets/global.toml 的 LocalSkillHub 目录。";

pub fn validate(root: &Path) -> Result<PathBuf, String> {
    if !root.is_absolute() {
        return Err(SELECT.to_owned());
    }
    let root = dunce::canonicalize(root).map_err(|_| SELECT.to_owned())?;
    let library = root.join("library");
    let targets = root.join("targets");
    let global = targets.join("global.toml");
    if !library.is_dir() || !targets.is_dir() || !global.is_file() {
        return Err(SELECT.to_owned());
    }
    for path in [library, targets, global, root.join(".local")] {
        if path.is_symlink() {
            return Err("资源库的管理目录和全局清单不能是符号链接".into());
        }
    }
    Ok(root)
}

fn remember(file: &Path, root: &Path) -> Result<(), String> {
    let parent = file.parent().ok_or("无法定位应用设置目录")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let tmp = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    serde_json::to_writer(tmp.as_file(), root).map_err(|e| e.to_string())?;
    tmp.persist(file)
        .map_err(|e| format!("无法记住资源库位置，{e}"))?;
    Ok(())
}

pub struct Workspace {
    preferences: PathBuf,
    root: Result<PathBuf, String>,
    engine: Option<Engine>,
}

impl Workspace {
    pub fn load(preferences: PathBuf, explicit: Option<PathBuf>) -> Self {
        let root = if let Some(path) = explicit {
            validate(&path).and_then(|root| {
                remember(&preferences, &root)?;
                Ok(root)
            })
        } else if preferences.exists() {
            fs::read(&preferences)
                .ok()
                .and_then(|raw| serde_json::from_slice::<PathBuf>(&raw).ok())
                .ok_or_else(|| SELECT.to_owned())
                .and_then(|path| validate(&path))
        } else {
            // Only auto-detect the checkout enclosing this executable, never
            // scan the user's home, sibling projects or a caller-provided CWD.
            std::env::current_exe()
                .ok()
                .and_then(|exe| exe.ancestors().skip(1).find_map(|p| validate(p).ok()))
                .ok_or_else(|| SELECT.to_owned())
        };
        Self {
            preferences,
            root,
            engine: None,
        }
    }

    pub fn choose(&mut self, path: &Path) -> Result<PathBuf, String> {
        let root = validate(path)?;
        if self.engine.as_ref().is_some_and(Engine::busy) {
            return Err("当前操作尚未完成，请稍后切换资源库。".into());
        }
        remember(&self.preferences, &root)?;
        self.stop();
        self.root = Ok(root.clone());
        Ok(root)
    }

    pub fn send(&mut self, operation: &str, data: Value) -> Result<Receiver, String> {
        if self.engine.as_ref().is_some_and(Engine::closed) {
            self.stop();
        }
        if self.engine.is_none() {
            let root = self.root.as_ref().map_err(Clone::clone)?;
            self.engine = Some(Engine::start(&validate(root)?)?);
        }
        self.engine.as_mut().unwrap().send(operation, data)
    }

    pub fn folder(&self, path: &Path) -> Result<PathBuf, String> {
        let root = self.root.as_ref().map_err(Clone::clone)?;
        let requested = root.join(path);
        let directory = dunce::canonicalize(&requested).map_err(|_| "目录不存在或无法访问")?;
        if !directory.starts_with(root) || !directory.is_dir() {
            return Err("仅可打开当前资源库内的目录".into());
        }
        Ok(directory)
    }

    pub fn stop(&mut self) {
        if let Some(engine) = self.engine.take() {
            engine.shutdown();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remembers_valid_folders_and_rejects_unrelated_locations() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("技能 库");
        let preferences = temp.path().join("config/last.json");
        fs::create_dir_all(root.join("library/skill")).unwrap();
        fs::create_dir_all(root.join("targets")).unwrap();
        fs::write(root.join("targets/global.toml"), "[assignments]\n").unwrap();
        let mut session = Workspace::load(preferences.clone(), Some(root.clone()));
        assert!(session.choose(temp.path()).is_err());
        let canonical = session.choose(&root).unwrap();
        assert_eq!(
            session.folder(Path::new("library/skill")).unwrap(),
            canonical.join("library/skill")
        );
        assert!(session.folder(Path::new("targets/global.toml")).is_err());
        assert!(session.folder(temp.path()).is_err());
        assert!(session.folder(Path::new("..")).is_err());
        let stored = Workspace::load(preferences.clone(), None);
        assert_eq!(stored.root.unwrap(), canonical);
        fs::remove_file(root.join("targets/global.toml")).unwrap();
        assert!(Workspace::load(preferences, None).root.is_err());
    }
}
