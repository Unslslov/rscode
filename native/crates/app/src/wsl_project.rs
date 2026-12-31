use anyhow::{Context, Result, ensure};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

pub(crate) struct Project {
    pub data: PathBuf,
    pub shared: PathBuf,
    pub extensions: PathBuf,
    pub bridge: PathBuf,
    pub config: String,
}

fn base() -> Option<PathBuf> {
    let dir = std::env::current_exe().ok()?.parent()?.join("wsl");
    dir.join("open.py").is_file().then_some(dir)
}

fn valid(distro: &str, folder: &str) -> bool {
    distro
        .as_bytes()
        .first()
        .is_some_and(u8::is_ascii_alphanumeric)
        && distro
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        && folder.starts_with('/')
        && !folder.contains(['\\', ':', '\r', '\n', '\0'])
        && folder[1..]
            .split('/')
            .all(|part| !matches!(part, "" | "." | ".."))
}

fn profile(base: &Path, distro: &str, folder: &str) -> PathBuf {
    let hash = Sha256::digest(folder.as_bytes());
    let key = hash[..8]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    base.join("profiles").join(distro).join(key)
}

fn read_project(base: &Path, distro: &str, folder: &str) -> Option<Project> {
    if !valid(distro, folder) {
        return None;
    }
    let work = profile(base, distro, folder);
    let config = std::fs::read_to_string(work.join("bridge.json")).ok()?;
    let meta: serde_json::Value = serde_json::from_str(&config).ok()?;
    let bridge = base.join("app/resources/app/out-exthost/bootstrap-exthost.js");
    if meta["distro"] != distro
        || meta["folder"] != folder
        || !meta["node"].as_str()?.starts_with('/')
        || !bridge.is_file()
    {
        return None;
    }
    Some(Project {
        data: work.join("data"),
        shared: work.join("shared"),
        extensions: base.join("packages").join(distro),
        bridge,
        config,
    })
}

pub(crate) fn for_workspace(workspace: &config::workspace::Workspace) -> Option<Project> {
    if workspace.file.is_some() || workspace.folders.len() != 1 {
        return None;
    }
    let uri = workspace.folders.first()?.uri();
    if uri.scheme != "file" || !uri.authority.eq_ignore_ascii_case("wsl.localhost") {
        return None;
    }
    let (distro, relative) = uri.path.strip_prefix('/')?.split_once('/')?;
    read_project(&base()?, distro, &format!("/{relative}"))
}

pub(crate) fn prepare(distro: &str, folder: &str) -> Result<PathBuf> {
    ensure!(valid(distro, folder), "Invalid distribution or folder");
    let base = base().context("WSL bridge is not installed")?;
    let items: Vec<serde_json::Value> =
        serde_json::from_slice(&std::fs::read(base.join("projects.json"))?)?;
    ensure!(
        items
            .iter()
            .any(|i| i["distro"] == distro && i["folder"] == folder),
        "Unknown WSL project"
    );
    let python =
        PathBuf::from(std::env::var_os("USERPROFILE").context("Missing Windows user profile")?)
            .join("AppData/Local/Programs/Python/Python313/python.exe");
    let mut command = std::process::Command::new(python);
    command
        .arg("-I")
        .arg(base.join("open.py"))
        .args([distro, folder, "--prepare"])
        .current_dir(&base);
    exthost::hide_console(&mut command);
    let result = command.output()?;
    ensure!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr).trim()
    );
    ensure!(
        read_project(&base, distro, folder).is_some(),
        "Incomplete WSL configuration"
    );
    Ok(PathBuf::from(format!(
        r"\\wsl.localhost\{distro}{}",
        folder.replace('/', "\\")
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    #[test]
    fn unc_workspace_preserves_linux_path() {
        let w = config::workspace::Workspace::unread(PathBuf::from(
            r"\\wsl.localhost\Ubuntu\home\test\Demo Folder",
        ));
        let u = w.folders[0].uri();
        assert_eq!(u.authority, "wsl.localhost");
        assert_eq!(u.path, "/Ubuntu/home/test/Demo Folder");
    }
    #[test]
    fn profile_matches_python() {
        assert_eq!(
            profile(Path::new("base"), "Ubuntu", "/home/test/demo"),
            Path::new("base/profiles/Ubuntu/0c796207f96701a8")
        );
    }
    #[test]
    fn reject_invalid_targets() {
        assert!(valid("Ubuntu-24.04", "/home/test/my project"));
        for (d, f) in [
            ("..", "/a"),
            ("-d", "/a"),
            ("Ubuntu", "/../etc"),
            ("Ubuntu", "C:/test"),
            ("Ubuntu", "/a\\b"),
        ] {
            assert!(!valid(d, f));
        }
    }
}
