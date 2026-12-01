//! Launch only an exact, verified saved conversation; no title/cwd-based discovery.

use std::path::{Path, PathBuf};

use super::{Result, conversations::Harness, invalid, text};
use crate::config::Settings;
use crate::model::Session;

/// Resolve on the owner before hc can interpret argv[0] as a template name.
pub fn resolve_executable(
    program: &str,
    environment: &std::collections::BTreeMap<String, String>,
    cwd: &Path,
) -> Result<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    text(program)?;
    if !cwd.is_absolute() {
        return Err(invalid("executable base directory must be absolute"));
    }
    let path = Path::new(program);
    let candidates = if path.is_absolute() || path.components().count() > 1 {
        vec![cwd.join(path)]
    } else {
        let search = match environment.get("PATH") {
            Some(path) => path.clone(),
            None => {
                // Match execvp's native search path when the launch environment omits PATH.
                let size = unsafe { libc::confstr(libc::_CS_PATH, std::ptr::null_mut(), 0) };
                if size == 0 {
                    return Err(invalid("default executable path is unavailable"));
                }
                let mut bytes = vec![0u8; size];
                if unsafe { libc::confstr(libc::_CS_PATH, bytes.as_mut_ptr().cast(), size) } != size
                {
                    return Err(invalid("default executable path is unavailable"));
                }
                bytes.pop();
                String::from_utf8(bytes)
                    .map_err(|_| invalid("default executable path must be UTF-8"))?
            }
        };
        std::env::split_paths(&search)
            .map(|directory| cwd.join(directory).join(program))
            .collect()
    };
    candidates
        .into_iter()
        .find(|path| {
            std::fs::metadata(path).is_ok_and(|metadata| {
                metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
            })
        })
        .ok_or_else(|| invalid("owner executable is unavailable"))
}

/// Harness invocation for resuming a Session in its directory.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionCommand {
    harness: Harness,
    argv: Vec<String>,
}

impl SessionCommand {
    pub fn for_session(session: &Session) -> Result<Self> {
        Self::for_session_with_program(session, None)
    }

    pub fn for_session_with_settings(session: &Session, settings: &Settings) -> Result<Self> {
        let harness: Harness = session
            .harness
            .parse()
            .map_err(|_| invalid(format!("unsupported session harness {:?}", session.harness)))?;
        let program = match harness {
            Harness::Pi => settings.pi.command.as_str(),
            Harness::Agy => settings.agy.command.as_str(),
            Harness::Claude => settings.claude.command.as_str(),
            Harness::Codex => settings.codex.command.as_str(),
        };
        Self::for_session_with_program(session, Some(program))
    }

    fn for_session_with_program(session: &Session, program: Option<&str>) -> Result<Self> {
        let harness: Harness = session
            .harness
            .parse()
            .map_err(|_| invalid(format!("unsupported session harness {:?}", session.harness)))?;
        let argv = vec![
            program
                .map(str::to_owned)
                .unwrap_or_else(|| harness.to_string()),
            match harness {
                Harness::Pi => "--session",
                Harness::Codex => "resume",
                Harness::Claude | Harness::Agy => "--resume",
            }
            .into(),
            session.id.clone(),
        ];
        for arg in &argv {
            text(arg)?;
        }
        Ok(Self { harness, argv })
    }
    pub fn harness(&self) -> Harness {
        self.harness
    }
    pub fn argv(&self) -> &[String] {
        &self.argv
    }
    pub fn command_text(&self) -> String {
        self.argv
            .iter()
            .map(|arg| shell_quote(arg))
            .collect::<Vec<_>>()
            .join(" ")
    }
}

fn shell_quote(value: &str) -> String {
    if !value.is_empty()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_@%+=:,./-".contains(&b))
    {
        value.into()
    } else {
        format!("'{}'", value.replace('\'', "'\"'\"'"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Title;

    #[test]
    fn session_command_maps_supported_harnesses() {
        for (harness, expected) in [
            ("pi", &["pi", "--session", "sess-1"][..]),
            ("codex", &["codex", "resume", "sess-1"][..]),
            ("claude", &["claude", "--resume", "sess-1"][..]),
            ("agy", &["agy", "--resume", "sess-1"][..]),
        ] {
            let session = Session::new(
                "host-1",
                harness,
                "sess-1",
                "str-1",
                Title::new("Lane", false),
            )
            .unwrap();
            let command = SessionCommand::for_session(&session).unwrap();
            assert_eq!(command.argv(), expected);
        }
    }

    #[test]
    fn session_command_uses_configured_harness_commands() {
        use crate::config::{
            AgySettings, ClaudeSettings, CodexSettings, HerdrSettings, LifecycleSettings,
            NamingSettings, PiSettings, SyncSettings,
        };
        use crate::frontend::FrontendMode;

        let settings = Settings {
            catalog_root: PathBuf::from("/tmp/catalog"),
            frontend: FrontendMode::Auto,
            naming: NamingSettings::default(),
            lifecycle: LifecycleSettings::default(),
            sync: SyncSettings::default(),
            herdr: HerdrSettings::default(),
            pi: PiSettings {
                command: "wrapped-pi".into(),
                ..PiSettings::default()
            },
            agy: AgySettings {
                command: "wrapped-agy".into(),
                ..AgySettings::default()
            },
            claude: ClaudeSettings {
                command: "wrapped-claude".into(),
            },
            codex: CodexSettings {
                command: "wrapped-codex".into(),
            },
        };
        for (harness, expected) in [
            ("pi", &["wrapped-pi", "--session", "sess-1"][..]),
            ("agy", &["wrapped-agy", "--resume", "sess-1"][..]),
            ("claude", &["wrapped-claude", "--resume", "sess-1"][..]),
            ("codex", &["wrapped-codex", "resume", "sess-1"][..]),
        ] {
            let session = Session::new(
                "host-1",
                harness,
                "sess-1",
                "str-1",
                Title::new("Lane", false),
            )
            .unwrap();
            let command = SessionCommand::for_session_with_settings(&session, &settings).unwrap();
            assert_eq!(command.argv(), expected);
        }
    }
}
