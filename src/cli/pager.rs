//! Owner-only read validation and a secure stdin pager; filenames never reach less.
use super::{CliError, Result};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::Path,
    process::{Command, Stdio},
};
#[cfg(target_os = "macos")]
use streams::process::{NativeProcessRunner, ProcessRequest, ProcessRunner};
use streams::{config::ViewerMode, runtime::launch::resolve_executable};
use strum::VariantNames;
#[allow(dead_code)]
const DOCUMENT_BYTES: u64 = 4 * 1024 * 1024;
#[allow(dead_code)]
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct FileIdentity {
    device: u64,
    inode: u64,
}
#[allow(dead_code)]
pub(super) fn observe_file(path: &Path) -> Result<FileIdentity> {
    let metadata = std::fs::symlink_metadata(path)?;
    if !metadata.is_file() {
        return Err(CliError::message("document viewer requires a regular file"));
    }
    Ok(FileIdentity {
        device: metadata.dev(),
        inode: metadata.ino(),
    })
}
#[allow(dead_code)]
pub(super) fn read_document(path: &Path, expected: FileIdentity) -> Result<Vec<u8>> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file()
        || expected
            != (FileIdentity {
                device: metadata.dev(),
                inode: metadata.ino(),
            })
    {
        return Err(CliError::message("document file changed during resolution"));
    }
    if metadata.len() > DOCUMENT_BYTES {
        return Err(CliError::message("document exceeds 4 MiB"));
    }
    read_bounded(file)
}
#[allow(dead_code)]
fn read_bounded(file: File) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    file.take(DOCUMENT_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > DOCUMENT_BYTES {
        return Err(CliError::message("document exceeds 4 MiB"));
    }
    Ok(bytes)
}
pub(super) fn show(program: &Path, content: &[u8], kind: &str) -> Result<()> {
    if !program.is_absolute() {
        return Err(CliError::message("pager executable must be absolute"));
    }
    let mut pager = Command::new(program)
        .arg("--")
        .env("LESSSECURE", "1")
        .env("LESS", "")
        .env_remove("LESSOPEN")
        .env_remove("LESSCLOSE")
        .stdin(Stdio::piped())
        .spawn()?;
    let written = pager
        .stdin
        .take()
        .expect("piped pager input")
        .write_all(content);
    let status = pager.wait()?;
    if !status.success() {
        return Err(CliError::message(format!(
            "{kind} viewer exited with {status}"
        )));
    }
    if let Err(error) = written
        && error.kind() != std::io::ErrorKind::BrokenPipe
    {
        return Err(error.into());
    }
    Ok(())
}

/// Resolve an optional CLI `--mode` override against the configured `herdr.viewer.mode`.
pub(super) fn resolve_viewer_mode(
    override_mode: Option<&str>,
    configured: ViewerMode,
) -> Result<ViewerMode> {
    match override_mode {
        None => Ok(configured),
        Some(raw) => raw.parse::<ViewerMode>().map_err(|_| {
            CliError::Usage(format!(
                "invalid viewer mode {raw:?}; expected one of: {}",
                ViewerMode::VARIANTS.join(", ")
            ))
        }),
    }
}

/// Environment variables forwarded to the OS default opener (`open` / `xdg-open`).
const SYSTEM_OPENER_ENV_KEYS: [&str; 6] = [
    "HOME",
    "PATH",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
];

fn filtered_system_opener_env(
    environment: &BTreeMap<String, String>,
) -> BTreeMap<std::ffi::OsString, std::ffi::OsString> {
    environment
        .iter()
        .filter(|(key, _)| SYSTEM_OPENER_ENV_KEYS.contains(&key.as_str()))
        .map(|(key, value)| (key.into(), value.into()))
        .collect()
}

#[cfg(target_os = "macos")]
fn open_with_system_target_macos(
    runner: &dyn ProcessRunner,
    environment: &BTreeMap<String, String>,
    target: &str,
) -> Result<()> {
    let env = filtered_system_opener_env(environment);
    runner
        .run(&ProcessRequest {
            program: "/usr/bin/open".into(),
            args: vec![target.into()],
            cwd: None,
            input: None,
            env,
            allowed: vec![0],
            timeout: 3.0,
        })
        .map(|_| ())
        .map_err(|error| CliError::message(error.message))
}

#[cfg(any(target_os = "linux", test))]
fn spawn_detached_with_early_check(mut cmd: Command, label: &str) -> Result<()> {
    use std::{
        os::unix::process::CommandExt,
        time::{Duration, Instant},
    };
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .map_err(|error| CliError::message(format!("{label} failed to start: {error}")))?;
    // Poll briefly so immediate opener errors (missing DISPLAY, no handler) are reported
    // explicitly, while still allowing foreground desktop viewers to stay alive detached.
    let deadline = Instant::now() + Duration::from_millis(250);
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(status)) => {
                return Err(CliError::message(format!("{label} exited with {status}")));
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    // Reap long-lived viewers on a background thread so long-lived hosts
                    // (e.g. classic card panes) never accumulate zombie processes.
                    let _ = std::thread::Builder::new()
                        .name(format!("{label}-reaper"))
                        .spawn(move || {
                            let _ = child.wait();
                        });
                    return Ok(());
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(error) => {
                return Err(CliError::message(format!("{label} wait failed: {error}")));
            }
        }
    }
}

/// Open a local file path or validated web URL with the platform's default desktop opener.
///
/// On macOS, delegates to `/usr/bin/open` through `NativeProcessRunner` (3 s timeout) because
/// LaunchServices detaches the desktop app immediately and `/usr/bin/open` exits with status
/// and stderr. On Linux, spawns `xdg-open` detached (`process_group(0)`, `Stdio::null()`) with
/// a brief early-exit check and background reaping so foreground viewers are never terminated
/// after launch and long-lived hosts do not leak zombies.
pub(super) fn open_with_system_target(
    environment: &BTreeMap<String, String>,
    target: &str,
) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        open_with_system_target_macos(&NativeProcessRunner, environment, target)
    }

    #[cfg(target_os = "linux")]
    {
        let env = filtered_system_opener_env(environment);
        let program = resolve_executable("xdg-open", environment, Path::new("/"))
            .map_err(|_| CliError::message("xdg-open is unavailable"))?;
        let mut cmd = Command::new(program);
        cmd.arg(target).env_clear().envs(env);
        spawn_detached_with_early_check(cmd, "xdg-open")
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (environment, target);
        Err(CliError::message(
            "system opener is only supported on macOS and Linux",
        ))
    }
}

/// View in-memory bytes (e.g. a catalog artifact) in the configured terminal viewer.
///
/// For `less` / `native` / `system`, pipes directly to `less` without writing a temp file.
/// For `editor` / `hunk`, materializes a read-only (`0o444`) copy inside a private
/// `TempDir` preserving the validated filename for syntax highlighting so the editor
/// can never mutate catalog artifact storage.
pub(super) fn view_bytes(
    mode: ViewerMode,
    environment: &BTreeMap<String, String>,
    cwd: &Path,
    filename: &str,
    content: &[u8],
    kind: &str,
) -> Result<()> {
    match mode {
        ViewerMode::Less | ViewerMode::Native | ViewerMode::System => {
            let program = resolve_executable("less", environment, cwd)
                .map_err(|_| CliError::message("less is unavailable"))?;
            show(&program, content, kind)
        }
        ViewerMode::Editor | ViewerMode::Hunk => {
            let dir = tempfile::Builder::new()
                .prefix("streams-artifact-")
                .tempdir()?;
            let safe_name = if !filename.is_empty()
                && !filename.contains('/')
                && !filename.contains('\\')
                && filename != "."
                && filename != ".."
            {
                filename
            } else {
                "artifact"
            };
            let file_path = dir.path().join(safe_name);
            fs::write(&file_path, content)?;
            fs::set_permissions(&file_path, fs::Permissions::from_mode(0o444))?;
            view_file(mode, environment, cwd, &file_path)
        }
    }
}

/// Open an existing regular file in the configured viewer (`editor`, `less`, `hunk`, or `system`).
pub(super) fn view_file(
    mode: ViewerMode,
    environment: &BTreeMap<String, String>,
    cwd: &Path,
    path: &Path,
) -> Result<()> {
    match mode {
        ViewerMode::Less | ViewerMode::Native => {
            let program = resolve_executable("less", environment, cwd)
                .map_err(|_| CliError::message("less is unavailable"))?;
            let bytes = std::fs::read(path).map_err(|error| {
                CliError::message(format!("cannot read {}: {error}", path.display()))
            })?;
            show(&program, &bytes, "document")
        }
        ViewerMode::Editor => {
            let editor = environment
                .get("VISUAL")
                .or_else(|| environment.get("EDITOR"))
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .unwrap_or("vi");
            let parts: Vec<&str> = editor.split_whitespace().collect();
            let program = resolve_executable(parts[0], environment, cwd)
                .map_err(|_| CliError::message(format!("editor {:?} is unavailable", parts[0])))?;
            let status = Command::new(program).args(&parts[1..]).arg(path).status()?;
            if !status.success() {
                return Err(CliError::message(format!("editor exited with {status}")));
            }
            Ok(())
        }
        ViewerMode::Hunk => {
            let program = resolve_executable("hunk", environment, cwd)
                .map_err(|_| CliError::message("hunk is unavailable"))?;
            let status = Command::new(program).arg(path).status()?;
            if !status.success() {
                return Err(CliError::message(format!("hunk exited with {status}")));
            }
            Ok(())
        }
        ViewerMode::System => {
            let target = path
                .to_str()
                .ok_or_else(|| CliError::message("document path must be valid UTF-8"))?;
            open_with_system_target(environment, target)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        os::unix::{ffi::OsStrExt, fs::symlink},
    };
    #[test]
    fn verified_identity_and_exact_size_are_required_before_reading() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("document");
        fs::write(&path, b"saved working bytes").unwrap();
        let identity = observe_file(&path).unwrap();
        assert_eq!(
            read_document(&path, identity).unwrap(),
            b"saved working bytes"
        );
        fs::rename(&path, directory.path().join("original")).unwrap();
        fs::write(&path, b"replacement").unwrap();
        assert!(read_document(&path, identity).is_err());
        let file = File::options().write(true).open(&path).unwrap();
        file.set_len(DOCUMENT_BYTES).unwrap();
        assert_eq!(
            read_document(&path, observe_file(&path).unwrap())
                .unwrap()
                .len() as u64,
            DOCUMENT_BYTES
        );
        file.set_len(DOCUMENT_BYTES + 1).unwrap();
        assert!(read_document(&path, observe_file(&path).unwrap()).is_err());
        assert!(
            read_bounded(File::open(&path).unwrap()).is_err(),
            "bounded read also rejects growth beyond a previously checked size"
        );
    }
    #[test]
    fn symlink_and_fifo_replacements_fail_without_following_or_blocking() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("document");
        fs::write(&path, b"original").unwrap();
        let identity = observe_file(&path).unwrap();
        let original = directory.path().join("original");
        fs::rename(&path, &original).unwrap();
        symlink(&original, &path).unwrap();
        assert!(read_document(&path, identity).is_err());
        fs::remove_file(&path).unwrap();
        let name = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        assert!(read_document(&path, identity).is_err());
    }
    #[test]
    fn executable_resolution_preserves_symlink_spelling_and_avoids_template_names() {
        use std::{collections::BTreeMap, os::unix::fs::PermissionsExt};
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        assert!(
            streams::runtime::launch::resolve_executable("sh", &BTreeMap::new(), root)
                .unwrap()
                .is_absolute()
        );
        assert!(
            streams::runtime::launch::resolve_executable(
                "sh",
                &BTreeMap::from([("PATH".into(), String::new())]),
                root
            )
            .is_err(),
            "an explicitly empty PATH is not the system default"
        );
        let program = root.join("launcher");
        fs::write(&program, b"#!/bin/sh\n").unwrap();
        fs::set_permissions(&program, fs::Permissions::from_mode(0o700)).unwrap();
        symlink(&program, root.join("pi")).unwrap();
        let environment = BTreeMap::from([("PATH".into(), root.display().to_string())]);
        assert_eq!(
            streams::runtime::launch::resolve_executable("pi", &environment, root).unwrap(),
            root.join("pi")
        );
        assert!(
            streams::runtime::launch::resolve_executable("missing", &environment, root).is_err()
        );
        fs::set_permissions(&program, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(streams::runtime::launch::resolve_executable("pi", &environment, root).is_err());
    }

    #[test]
    fn view_bytes_honors_editor_mode_with_readonly_named_temp_file() {
        use std::{collections::BTreeMap, os::unix::fs::PermissionsExt};
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let out_file = root.join("editor-capture.txt");
        let fake_editor = root.join("fake-editor");
        let script = format!(
            "#!/bin/sh\n\
             target=\"$1\"\n\
             if [ -w \"$target\" ]; then writable=writable; else writable=readonly; fi\n\
             printf '%s\\n%s\\n' \"$(basename \"$target\")\" \"$writable\" > \"{}\"\n\
             cat \"$target\" >> \"{}\"\n",
            out_file.display(),
            out_file.display(),
        );
        fs::write(&fake_editor, script).unwrap();
        fs::set_permissions(&fake_editor, fs::Permissions::from_mode(0o700)).unwrap();

        let env = BTreeMap::from([
            ("PATH".into(), "/usr/bin:/bin".into()),
            ("EDITOR".into(), fake_editor.display().to_string()),
        ]);
        view_bytes(
            ViewerMode::Editor,
            &env,
            root,
            "findings.md",
            b"# Hello artifact\n",
            "artifact",
        )
        .unwrap();

        let captured = fs::read_to_string(&out_file).unwrap();
        assert_eq!(captured, "findings.md\nreadonly\n# Hello artifact\n");
    }

    #[test]
    fn view_bytes_honors_less_mode_via_stdin_without_temp_file() {
        use std::{collections::BTreeMap, os::unix::fs::PermissionsExt};
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let out_file = root.join("less-capture.txt");
        let fake_less = root.join("less");
        let script = format!("#!/bin/sh\ncat > \"{}\"\n", out_file.display());
        fs::write(&fake_less, script).unwrap();
        fs::set_permissions(&fake_less, fs::Permissions::from_mode(0o700)).unwrap();

        let env = BTreeMap::from([("PATH".into(), format!("{}:/usr/bin:/bin", root.display()))]);
        view_bytes(
            ViewerMode::Less,
            &env,
            root,
            "notes.txt",
            b"piped bytes",
            "artifact",
        )
        .unwrap();

        assert_eq!(fs::read_to_string(&out_file).unwrap(), "piped bytes");
    }

    #[test]
    fn resolve_viewer_mode_applies_override_or_configured_default() {
        assert_eq!(
            resolve_viewer_mode(None, ViewerMode::Native).unwrap(),
            ViewerMode::Native
        );
        assert_eq!(
            resolve_viewer_mode(Some("editor"), ViewerMode::Native).unwrap(),
            ViewerMode::Editor
        );
        assert_eq!(
            resolve_viewer_mode(Some("system"), ViewerMode::Editor).unwrap(),
            ViewerMode::System
        );
        assert!(resolve_viewer_mode(Some("bogus"), ViewerMode::Editor).is_err());
    }

    #[test]
    fn view_bytes_system_mode_falls_back_to_less_via_stdin() {
        use std::{collections::BTreeMap, os::unix::fs::PermissionsExt};
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let out_file = root.join("less-system-capture.txt");
        let fake_less = root.join("less");
        let script = format!("#!/bin/sh\ncat > \"{}\"\n", out_file.display());
        fs::write(&fake_less, script).unwrap();
        fs::set_permissions(&fake_less, fs::Permissions::from_mode(0o700)).unwrap();

        let env = BTreeMap::from([("PATH".into(), format!("{}:/usr/bin:/bin", root.display()))]);
        view_bytes(
            ViewerMode::System,
            &env,
            root,
            "notes.txt",
            b"artifact fallback",
            "artifact",
        )
        .unwrap();

        assert_eq!(fs::read_to_string(&out_file).unwrap(), "artifact fallback");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn open_with_system_target_uses_platform_opener_allowlisted_env_and_timeout() {
        use std::ffi::OsStr;
        use std::sync::Mutex;
        use streams::process::{ProcessError, ProcessOutput};

        struct RecordingRunner {
            requests: Mutex<Vec<ProcessRequest>>,
            fail_message: Option<String>,
        }
        impl ProcessRunner for RecordingRunner {
            fn run(
                &self,
                request: &ProcessRequest,
            ) -> std::result::Result<ProcessOutput, ProcessError> {
                self.requests.lock().unwrap().push(request.clone());
                if let Some(message) = &self.fail_message {
                    return Err(ProcessError {
                        message: message.clone(),
                        code: Some(1),
                        stdout: Vec::new(),
                        stderr: Vec::new(),
                    });
                }
                Ok(ProcessOutput {
                    status: std::process::Command::new("/usr/bin/true")
                        .status()
                        .or_else(|_| std::process::Command::new("/bin/true").status())
                        .unwrap(),
                    stdout: Vec::new(),
                    stderr: Vec::new(),
                })
            }
        }

        let env = BTreeMap::from([
            ("HOME".into(), "/Users/tester".into()),
            ("PATH".into(), "/usr/bin:/bin".into()),
            ("DISPLAY".into(), ":0".into()),
            ("SECRET_TOKEN".into(), "must-not-leak".into()),
            ("EDITOR".into(), "nvim".into()),
        ]);

        let ok_runner = RecordingRunner {
            requests: Mutex::new(Vec::new()),
            fail_message: None,
        };
        open_with_system_target_macos(&ok_runner, &env, "/Users/tester/repo/docs/spec.md").unwrap();
        let reqs = ok_runner.requests.lock().unwrap();
        assert_eq!(reqs.len(), 1);
        let req = &reqs[0];
        assert_eq!(req.program, Path::new("/usr/bin/open"));
        assert_eq!(
            req.args,
            vec![OsStr::new("/Users/tester/repo/docs/spec.md")]
        );
        assert_eq!(req.allowed, vec![0]);
        assert_eq!(req.timeout, 3.0);
        assert_eq!(
            req.env
                .get(OsStr::new("HOME"))
                .map(std::ffi::OsString::as_os_str),
            Some(OsStr::new("/Users/tester"))
        );
        assert_eq!(
            req.env
                .get(OsStr::new("PATH"))
                .map(std::ffi::OsString::as_os_str),
            Some(OsStr::new("/usr/bin:/bin"))
        );
        assert_eq!(
            req.env
                .get(OsStr::new("DISPLAY"))
                .map(std::ffi::OsString::as_os_str),
            Some(OsStr::new(":0"))
        );
        assert!(!req.env.contains_key(OsStr::new("SECRET_TOKEN")));
        assert!(!req.env.contains_key(OsStr::new("EDITOR")));

        let err_runner = RecordingRunner {
            requests: Mutex::new(Vec::new()),
            fail_message: Some("native command failed (exit status: 1): no application".into()),
        };
        let err =
            open_with_system_target_macos(&err_runner, &env, "/Users/tester/repo/docs/spec.md")
                .unwrap_err()
                .to_string();
        assert!(err.contains("no application"), "{err}");
    }

    #[test]
    fn spawn_detached_with_early_check_surfaces_fast_errors_and_keeps_long_running_viewer_alive() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();

        // 1. Fast exit 0 succeeds immediately.
        let mut ok_cmd = Command::new("/bin/sh");
        ok_cmd.args(["-c", "exit 0"]);
        spawn_detached_with_early_check(ok_cmd, "xdg-open").unwrap();

        // 2. Fast non-zero exit is surfaced explicitly instead of silently dropped.
        let mut fail_cmd = Command::new("/bin/sh");
        fail_cmd.args(["-c", "exit 7"]);
        let err = spawn_detached_with_early_check(fail_cmd, "xdg-open")
            .unwrap_err()
            .to_string();
        assert!(err.contains("xdg-open exited with"), "{err}");

        // 3. Long-running viewer returns Ok after the brief check without terminating the child.
        let tmp_file = root.join("marker.tmp");
        let out_file = root.join("marker.txt");
        let mut slow_cmd = Command::new("/bin/sh");
        slow_cmd.args([
            "-c",
            &format!(
                "sleep 0.4 && printf 'still-alive\\n' > \"{}\" && mv \"{}\" \"{}\"",
                tmp_file.display(),
                tmp_file.display(),
                out_file.display()
            ),
        ]);
        spawn_detached_with_early_check(slow_cmd, "xdg-open").unwrap();

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while !out_file.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert_eq!(fs::read_to_string(&out_file).unwrap(), "still-alive\n");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn open_with_system_target_spawns_detached_xdg_open_with_allowlisted_env() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let tmp_file = root.join("xdg-capture.tmp");
        let out_file = root.join("xdg-capture.txt");
        let fake_xdg = root.join("xdg-open");
        let script = format!(
            "#!/bin/sh\nprintf '%s|%s|%s\\n' \"$1\" \"$HOME\" \"${{SECRET_TOKEN:-unset}}\" > \"{}\" && mv \"{}\" \"{}\"\n",
            tmp_file.display(),
            tmp_file.display(),
            out_file.display()
        );
        fs::write(&fake_xdg, script).unwrap();
        fs::set_permissions(&fake_xdg, fs::Permissions::from_mode(0o700)).unwrap();

        let env = BTreeMap::from([
            ("HOME".into(), "/home/tester".into()),
            ("PATH".into(), format!("{}:/usr/bin:/bin", root.display())),
            ("SECRET_TOKEN".into(), "must-not-leak".into()),
        ]);
        open_with_system_target(&env, "/home/tester/doc.md").unwrap();

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while !out_file.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert_eq!(
            fs::read_to_string(&out_file).unwrap(),
            "/home/tester/doc.md|/home/tester|unset\n"
        );

        let empty_env = BTreeMap::from([("PATH".into(), String::new())]);
        let err = open_with_system_target(&empty_env, "/home/tester/doc.md")
            .unwrap_err()
            .to_string();
        assert!(err.contains("xdg-open is unavailable"), "{err}");
    }
}
