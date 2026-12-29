use crate::hub::Operations;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

const SELECT: &str =
    "尚未选择资源库，请选择含有 library 目录的 LocalSkillHub 资源库根目录。";

pub fn has_exact_dir(root: &Path, expected: &str) -> bool {
    fs::read_dir(root)
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .any(|entry| entry.file_name() == expected && entry.path().is_dir())
}

pub fn validate(root: &Path) -> Result<PathBuf, String> {
    if !root.is_absolute() {
        return Err(SELECT.to_owned());
    }
    let root = dunce::canonicalize(root).map_err(|_| SELECT.to_owned())?;
    if root.parent().is_none() {
        return Err(SELECT.to_owned());
    }
    let library = root.join("library");
    let targets = root.join("targets");
    let global = targets.join("global.toml");
    let local = root.join(".local");
    for path in [&library, &targets, &global, &local] {
        if path.is_symlink() {
            return Err("资源库的管理目录和全局清单不能是符号链接".into());
        }
    }
    if !has_exact_dir(&root, "library")
        || (targets.exists() && !targets.is_dir())
        || (global.exists() && !global.is_file())
    {
        return Err(SELECT.to_owned());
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
    operations: Option<Arc<Operations>>,
    inflight: Arc<AtomicUsize>,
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
                .and_then(|exe| {
                    exe.ancestors().skip(1).find_map(|p| {
                        if p.join("targets/global.toml").is_file()
                            || p.join("src-tauri/Cargo.toml").is_file()
                        {
                            validate(p).ok()
                        } else {
                            None
                        }
                    })
                })
                .ok_or_else(|| SELECT.to_owned())
        };
        Self {
            preferences,
            root,
            operations: None,
            inflight: Arc::new(AtomicUsize::new(0)),
        }
    }

    pub fn choose(&mut self, path: &Path) -> Result<PathBuf, String> {
        let root = validate(path)?;
        if self.inflight.load(Ordering::SeqCst) > 0 {
            return Err("当前操作尚未完成，请稍后切换资源库。".into());
        }
        remember(&self.preferences, &root)?;
        self.operations = Some(Arc::new(Operations::new(&root, None)));
        self.root = Ok(root.clone());
        Ok(root)
    }

    pub fn prepare(&mut self) -> Result<(Arc<Operations>, Arc<AtomicUsize>), String> {
        let root = self.root.as_ref().map_err(Clone::clone)?;
        let validated = validate(root)?;
        let ops = match &self.operations {
            Some(existing) if existing.hub.root == validated => Arc::clone(existing),
            _ => {
                let created = Arc::new(Operations::new(&validated, None));
                self.operations = Some(Arc::clone(&created));
                created
            }
        };
        self.inflight.fetch_add(1, Ordering::SeqCst);
        Ok((ops, Arc::clone(&self.inflight)))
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
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remembers_valid_folders_without_requiring_precreated_targets_and_rejects_invalid_locations() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("技能 库");
        let upper_case = temp.path().join("FakeHome");
        let preferences = temp.path().join("config/last.json");
        fs::create_dir_all(root.join("library/skill")).unwrap();
        fs::create_dir_all(upper_case.join("Library")).unwrap();

        let mut session = Workspace::load(preferences.clone(), Some(root.clone()));
        assert!(session.choose(temp.path()).is_err());
        assert!(session.choose(&upper_case).is_err());
        let canonical = session.choose(&root).unwrap();
        assert_eq!(
            session.folder(Path::new("library/skill")).unwrap(),
            canonical.join("library/skill")
        );
        assert!(session.folder(temp.path()).is_err());
        assert!(session.folder(Path::new("..")).is_err());
        let stored = Workspace::load(preferences.clone(), None);
        assert_eq!(stored.root.unwrap(), canonical);

        fs::remove_dir_all(root.join("library")).unwrap();
        assert!(Workspace::load(preferences, None).root.is_err());
    }
}
