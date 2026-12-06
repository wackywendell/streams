//! Embedded static integration assets and idempotent `streams setup` installer.
//!
//! Follows observe-compare-act: inspect destinations first, preserve symlinks,
//! write only changed files atomically, prune stale managed files, and run
//! optional external validators (`herdr-app check`, `agy plugin validate`) when
//! available on `PATH`.

use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::OsString,
    fs,
    io::Write,
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    str::FromStr,
};

use serde::Serialize;
use tempfile::NamedTempFile;

use crate::process::{NativeProcessRunner, ProcessRequest, ProcessRunner};

pub mod assets {
    include!(concat!(env!("OUT_DIR"), "/embedded_assets.rs"));
}

use assets::{
    AGY_PLUGIN_FILES, BundledFile, HERDR_APP_LAYOUT_FILE, HERDR_APP_MOD_FILES, SKILL_FILES,
};

const VALIDATOR_TIMEOUT_SECS: f64 = 15.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Component {
    Skill,
    HerdrApp,
    HerdrLayout,
    AgyPlugin,
}

impl Component {
    pub const ALL_ORDERED: [Self; 4] = [
        Self::Skill,
        Self::HerdrApp,
        Self::HerdrLayout,
        Self::AgyPlugin,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Skill => "skill",
            Self::HerdrApp => "herdr-app",
            Self::HerdrLayout => "herdr-layout",
            Self::AgyPlugin => "agy-plugin",
        }
    }
}

impl FromStr for Component {
    type Err = String;

    fn from_str(s: &str) -> std::result::Result<Self, Self::Err> {
        match s {
            "skill" => Ok(Self::Skill),
            "herdr-app" => Ok(Self::HerdrApp),
            "herdr-layout" => Ok(Self::HerdrLayout),
            "agy-plugin" => Ok(Self::AgyPlugin),
            _ => Err(format!(
                "invalid component {s:?}; expected one of: skill, herdr-app, herdr-layout, agy-plugin"
            )),
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct SetupOptions {
    /// Enable `skill`, `herdr-app`, and `agy-plugin` regardless of auto-detection.
    /// `herdr-layout` remains opt-in unless explicitly enabled.
    pub all: bool,
    /// Disable defaults and enable only these components before applying per-component overrides.
    pub only: Vec<Component>,
    pub skill: Option<bool>,
    pub herdr_app: Option<bool>,
    pub herdr_layout: Option<bool>,
    pub agy_plugin: Option<bool>,
    /// Observe and report planned changes without modifying disk or running validators.
    pub check: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ComponentStatus {
    Installed,
    Updated,
    Unchanged,
    WouldInstall,
    WouldUpdate,
    Skipped,
}

impl ComponentStatus {
    pub fn as_label(self) -> &'static str {
        match self {
            Self::Installed => "installed",
            Self::Updated => "updated",
            Self::Unchanged => "unchanged",
            Self::WouldInstall => "would install",
            Self::WouldUpdate => "would update",
            Self::Skipped => "skipped",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ValidationStatus {
    Passed,
    Skipped,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ValidationReport {
    pub tool: String,
    pub status: ValidationStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ComponentReport {
    pub component: Component,
    pub path: PathBuf,
    pub status: ComponentStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub written: usize,
    pub removed: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub validation: Option<ValidationReport>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SetupReport {
    pub check: bool,
    pub ok: bool,
    pub components: Vec<ComponentReport>,
}

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct SetupError(String);

impl SetupError {
    fn new(message: impl Into<String>) -> Self {
        Self(message.into())
    }
}

struct TargetPaths {
    skill_dir: PathBuf,
    herdr_app_home: PathBuf,
    herdr_app_mod_dir: PathBuf,
    herdr_app_layout_file: PathBuf,
    agy_plugins_dir: PathBuf,
    agy_plugin_dir: PathBuf,
}

impl TargetPaths {
    fn resolve(environment: &BTreeMap<String, String>, cwd: &Path) -> Result<Self, SetupError> {
        let home = environment
            .get("HOME")
            .filter(|v| !v.is_empty() && !v.contains('\0'))
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .ok_or_else(|| {
                SetupError::new("HOME must be set to an absolute path without NUL characters")
            })?;

        let resolve_dir = |var: &str, default: PathBuf| -> Result<PathBuf, SetupError> {
            match environment.get(var) {
                Some(raw) if !raw.is_empty() => {
                    if raw.contains('\0') {
                        return Err(SetupError::new(format!(
                            "{var} must not contain NUL characters"
                        )));
                    }
                    let expanded = if raw == "~" {
                        home.clone()
                    } else if let Some(rest) = raw.strip_prefix("~/") {
                        home.join(rest)
                    } else {
                        let path = PathBuf::from(raw);
                        if path.is_absolute() {
                            path
                        } else {
                            cwd.join(path)
                        }
                    };
                    Ok(expanded)
                }
                _ => Ok(default),
            }
        };

        let agents_skills_dir = resolve_dir("AGENTS_SKILLS_DIR", home.join(".agents/skills"))?;
        let herdr_app_home = resolve_dir("HERDR_APP_HOME", home.join(".config/herdr-app"))?;
        let agy_plugins_dir = resolve_dir("AGY_PLUGINS_DIR", home.join(".gemini/config/plugins"))?;

        Ok(Self {
            skill_dir: agents_skills_dir.join("streams"),
            herdr_app_mod_dir: herdr_app_home.join("mods/streams"),
            herdr_app_layout_file: herdr_app_home.join("layouts/streams.json"),
            herdr_app_home,
            agy_plugin_dir: agy_plugins_dir.join("streams"),
            agy_plugins_dir,
        })
    }
}

enum Decision {
    Enabled,
    Disabled(&'static str),
}

fn decide_component(
    component: Component,
    options: &SetupOptions,
    detected: bool,
    not_detected_reason: &'static str,
) -> Decision {
    let explicit = match component {
        Component::Skill => options.skill,
        Component::HerdrApp => options.herdr_app,
        Component::HerdrLayout => options.herdr_layout,
        Component::AgyPlugin => options.agy_plugin,
    };
    if let Some(enabled) = explicit {
        return if enabled {
            Decision::Enabled
        } else {
            Decision::Disabled("disabled by flag")
        };
    }

    if !options.only.is_empty() {
        return if options.only.contains(&component) {
            Decision::Enabled
        } else {
            Decision::Disabled("excluded by --only")
        };
    }

    if options.all {
        return match component {
            Component::HerdrLayout => Decision::Disabled("opt-in (pass --herdr-layout)"),
            _ => Decision::Enabled,
        };
    }

    match component {
        Component::Skill => Decision::Enabled,
        Component::HerdrLayout => Decision::Disabled("opt-in (pass --herdr-layout)"),
        Component::HerdrApp | Component::AgyPlugin => {
            if detected {
                Decision::Enabled
            } else {
                Decision::Disabled(not_detected_reason)
            }
        }
    }
}

pub fn run(
    options: &SetupOptions,
    environment: &BTreeMap<String, String>,
    cwd: &Path,
) -> Result<SetupReport, SetupError> {
    let runner = NativeProcessRunner;
    run_with_runner(options, environment, cwd, &runner)
}

pub fn run_with_runner(
    options: &SetupOptions,
    environment: &BTreeMap<String, String>,
    cwd: &Path,
    runner: &dyn ProcessRunner,
) -> Result<SetupReport, SetupError> {
    let paths = TargetPaths::resolve(environment, cwd)?;
    let herdr_app_bin = find_executable_in_path("herdr-app", environment);
    let agy_bin = find_executable_in_path("agy", environment);

    let herdr_detected = herdr_app_bin.is_some() || path_exists_or_symlink(&paths.herdr_app_home);
    let agy_detected = agy_bin.is_some() || path_exists_or_symlink(&paths.agy_plugins_dir);

    let mut components = Vec::new();
    let mut all_ok = true;

    for component in Component::ALL_ORDERED {
        let (target_path, decision) = match component {
            Component::Skill => (
                paths.skill_dir.clone(),
                decide_component(component, options, true, ""),
            ),
            Component::HerdrApp => (
                paths.herdr_app_mod_dir.clone(),
                decide_component(component, options, herdr_detected, "herdr-app not detected"),
            ),
            Component::HerdrLayout => (
                paths.herdr_app_layout_file.clone(),
                decide_component(component, options, false, ""),
            ),
            Component::AgyPlugin => (
                paths.agy_plugin_dir.clone(),
                decide_component(component, options, agy_detected, "agy not detected"),
            ),
        };

        let mut report = match decision {
            Decision::Disabled(reason) => ComponentReport {
                component,
                path: target_path,
                status: ComponentStatus::Skipped,
                reason: Some(reason.into()),
                written: 0,
                removed: 0,
                validation: None,
            },
            Decision::Enabled => match component {
                Component::Skill => {
                    sync_directory_bundle(component, &target_path, SKILL_FILES, options.check)?
                }
                Component::HerdrApp => sync_directory_bundle(
                    component,
                    &target_path,
                    HERDR_APP_MOD_FILES,
                    options.check,
                )?,
                Component::HerdrLayout => sync_single_file(
                    component,
                    &target_path,
                    HERDR_APP_LAYOUT_FILE,
                    options.check,
                )?,
                Component::AgyPlugin => {
                    sync_directory_bundle(component, &target_path, AGY_PLUGIN_FILES, options.check)?
                }
            },
        };

        if !options.check && report.status != ComponentStatus::Skipped {
            let validation = match component {
                Component::HerdrApp => Some(run_validator(
                    "herdr-app",
                    herdr_app_bin.as_deref(),
                    &["check", &report.path.to_string_lossy()],
                    environment,
                    cwd,
                    runner,
                )),
                Component::AgyPlugin => Some(run_validator(
                    "agy",
                    agy_bin.as_deref(),
                    &["plugin", "validate", &report.path.to_string_lossy()],
                    environment,
                    cwd,
                    runner,
                )),
                Component::Skill | Component::HerdrLayout => None,
            };
            if let Some(ref outcome) = validation
                && outcome.status == ValidationStatus::Failed
            {
                all_ok = false;
            }
            report.validation = validation;
        }

        components.push(report);
    }

    Ok(SetupReport {
        check: options.check,
        ok: all_ok,
        components,
    })
}

fn path_exists_or_symlink(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

fn find_executable_in_path(name: &str, environment: &BTreeMap<String, String>) -> Option<PathBuf> {
    let raw_path = environment.get("PATH")?;
    for dir in std::env::split_paths(raw_path) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate = dir.join(name);
        if let Ok(meta) = fs::metadata(&candidate)
            && meta.is_file()
            && (meta.mode() & 0o111 != 0)
        {
            return Some(candidate);
        }
    }
    None
}

fn run_validator(
    tool: &str,
    program: Option<&Path>,
    args: &[&str],
    environment: &BTreeMap<String, String>,
    cwd: &Path,
    runner: &dyn ProcessRunner,
) -> ValidationReport {
    let Some(program) = program else {
        return ValidationReport {
            tool: tool.into(),
            status: ValidationStatus::Skipped,
            detail: Some(format!("{tool} not found on PATH")),
        };
    };

    let env: BTreeMap<OsString, OsString> = environment
        .iter()
        .map(|(k, v)| (OsString::from(k), OsString::from(v)))
        .collect();
    let request = ProcessRequest {
        program: program.to_path_buf(),
        args: args.iter().map(OsString::from).collect(),
        cwd: Some(cwd.to_path_buf()),
        input: None,
        env,
        allowed: vec![0],
        timeout: VALIDATOR_TIMEOUT_SECS,
    };

    match runner.run(&request) {
        Ok(_) => ValidationReport {
            tool: tool.into(),
            status: ValidationStatus::Passed,
            detail: None,
        },
        Err(error) => {
            let stderr = String::from_utf8_lossy(&error.stderr).trim().to_owned();
            let stdout = String::from_utf8_lossy(&error.stdout).trim().to_owned();
            let detail = if !stderr.is_empty() {
                stderr
            } else if !stdout.is_empty() {
                stdout
            } else {
                error.message
            };
            ValidationReport {
                tool: tool.into(),
                status: ValidationStatus::Failed,
                detail: Some(detail),
            }
        }
    }
}

fn symlink_reason(path: &Path) -> String {
    match fs::read_link(path) {
        Ok(target) => format!("symlink -> {}", target.display()),
        Err(_) => "existing symlink preserved".into(),
    }
}

fn file_matches(path: &Path, desired: BundledFile) -> Result<bool, SetupError> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => {
            return Err(SetupError::new(format!(
                "cannot inspect {}: {e}",
                path.display()
            )));
        }
    };
    if !meta.file_type().is_file() {
        return Ok(false);
    }
    let is_exec = (meta.mode() & 0o100) != 0;
    if is_exec != desired.executable {
        return Ok(false);
    }
    let existing = fs::read(path)
        .map_err(|e| SetupError::new(format!("cannot read {}: {e}", path.display())))?;
    Ok(existing == desired.bytes)
}

fn atomic_write_asset(path: &Path, desired: BundledFile) -> Result<(), SetupError> {
    let parent = path
        .parent()
        .ok_or_else(|| SetupError::new(format!("destination has no parent: {}", path.display())))?;
    fs::create_dir_all(parent).map_err(|e| {
        SetupError::new(format!("cannot create directory {}: {e}", parent.display()))
    })?;

    // If an unexpected directory sits where a file must go, remove it before persisting.
    if let Ok(meta) = fs::symlink_metadata(path)
        && meta.file_type().is_dir()
    {
        fs::remove_dir_all(path).map_err(|e| {
            SetupError::new(format!(
                "cannot replace directory at {}: {e}",
                path.display()
            ))
        })?;
    }

    let mode = if desired.executable { 0o755 } else { 0o644 };
    let mut tmp = NamedTempFile::new_in(parent).map_err(|e| {
        SetupError::new(format!(
            "cannot create temporary file in {}: {e}",
            parent.display()
        ))
    })?;
    tmp.write_all(desired.bytes)
        .map_err(|e| SetupError::new(format!("cannot write {}: {e}", path.display())))?;
    tmp.as_file()
        .set_permissions(fs::Permissions::from_mode(mode))
        .map_err(|e| {
            SetupError::new(format!("cannot set permissions on {}: {e}", path.display()))
        })?;
    tmp.persist(path)
        .map_err(|e| SetupError::new(format!("cannot replace {}: {}", path.display(), e.error)))?;
    Ok(())
}

fn sync_directory_bundle(
    component: Component,
    dest_dir: &Path,
    bundle: &[BundledFile],
    check: bool,
) -> Result<ComponentReport, SetupError> {
    let existed = match fs::symlink_metadata(dest_dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Ok(ComponentReport {
                    component,
                    path: dest_dir.to_path_buf(),
                    status: ComponentStatus::Skipped,
                    reason: Some(symlink_reason(dest_dir)),
                    written: 0,
                    removed: 0,
                    validation: None,
                });
            }
            if !meta.file_type().is_dir() {
                return Err(SetupError::new(format!(
                    "refusing to overwrite non-directory at {}",
                    dest_dir.display()
                )));
            }
            true
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => {
            return Err(SetupError::new(format!(
                "cannot inspect {}: {e}",
                dest_dir.display()
            )));
        }
    };

    let mut expected_files = BTreeSet::new();
    let mut expected_dirs = BTreeSet::new();
    for file in bundle {
        expected_files.insert(file.path.to_string());
        let mut cursor = Path::new(file.path).parent();
        while let Some(dir) = cursor {
            if dir.as_os_str().is_empty() {
                break;
            }
            expected_dirs.insert(dir.to_string_lossy().into_owned());
            cursor = dir.parent();
        }
    }

    let mut written = 0usize;
    for &file in bundle {
        let dest_path = dest_dir.join(file.path);
        if !file_matches(&dest_path, file)? {
            written += 1;
            if !check {
                atomic_write_asset(&dest_path, file)?;
            }
        }
    }

    let removed = if existed {
        prune_stale_entries(
            component,
            dest_dir,
            "",
            &expected_files,
            &expected_dirs,
            check,
        )?
        .0
    } else {
        0
    };

    let status = if !existed {
        if check {
            ComponentStatus::WouldInstall
        } else {
            ComponentStatus::Installed
        }
    } else if written > 0 || removed > 0 {
        if check {
            ComponentStatus::WouldUpdate
        } else {
            ComponentStatus::Updated
        }
    } else {
        ComponentStatus::Unchanged
    };

    Ok(ComponentReport {
        component,
        path: dest_dir.to_path_buf(),
        status,
        reason: None,
        written,
        removed,
        validation: None,
    })
}

fn is_ignored_during_prune(component: Component, name: &str) -> bool {
    match component {
        // herdr-app generates type definitions and tooling files inside loaded mod directories.
        Component::HerdrApp => {
            name.starts_with('.')
                || name == "node_modules"
                || name == "jsconfig.json"
                || name.ends_with(".d.ts")
        }
        Component::Skill | Component::HerdrLayout | Component::AgyPlugin => false,
    }
}

fn prune_stale_entries(
    component: Component,
    root: &Path,
    rel_dir: &str,
    expected_files: &BTreeSet<String>,
    expected_dirs: &BTreeSet<String>,
    check: bool,
) -> Result<(usize, bool), SetupError> {
    let dir_path = if rel_dir.is_empty() {
        root.to_path_buf()
    } else {
        root.join(rel_dir)
    };
    let mut removed = 0usize;
    let mut has_kept_entries = false;
    let entries = fs::read_dir(&dir_path).map_err(|e| {
        SetupError::new(format!("cannot read directory {}: {e}", dir_path.display()))
    })?;

    for entry in entries {
        let entry = entry.map_err(|e| {
            SetupError::new(format!("cannot read entry in {}: {e}", dir_path.display()))
        })?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if is_ignored_during_prune(component, &name) {
            has_kept_entries = true;
            continue;
        }
        let rel = if rel_dir.is_empty() {
            name
        } else {
            format!("{rel_dir}/{name}")
        };
        let path = entry.path();
        let file_type = entry
            .file_type()
            .map_err(|e| SetupError::new(format!("cannot inspect {}: {e}", path.display())))?;

        if file_type.is_dir() {
            let (child_removed, child_kept) =
                prune_stale_entries(component, root, &rel, expected_files, expected_dirs, check)?;
            removed += child_removed;
            if expected_dirs.contains(&rel) || child_kept {
                has_kept_entries = true;
            } else if !check {
                fs::remove_dir(&path).map_err(|e| {
                    SetupError::new(format!(
                        "cannot remove stale directory {}: {e}",
                        path.display()
                    ))
                })?;
            }
        } else if !expected_files.contains(&rel) {
            removed += 1;
            if !check {
                fs::remove_file(&path).map_err(|e| {
                    SetupError::new(format!("cannot remove stale file {}: {e}", path.display()))
                })?;
            }
        } else {
            has_kept_entries = true;
        }
    }
    Ok((removed, has_kept_entries))
}

fn sync_single_file(
    component: Component,
    dest_file: &Path,
    file: BundledFile,
    check: bool,
) -> Result<ComponentReport, SetupError> {
    if let Some(parent) = dest_file.parent()
        && let Ok(meta) = fs::symlink_metadata(parent)
        && meta.file_type().is_symlink()
    {
        return Ok(ComponentReport {
            component,
            path: dest_file.to_path_buf(),
            status: ComponentStatus::Skipped,
            reason: Some(format!("parent {}", symlink_reason(parent))),
            written: 0,
            removed: 0,
            validation: None,
        });
    }

    let existed = match fs::symlink_metadata(dest_file) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Ok(ComponentReport {
                    component,
                    path: dest_file.to_path_buf(),
                    status: ComponentStatus::Skipped,
                    reason: Some(symlink_reason(dest_file)),
                    written: 0,
                    removed: 0,
                    validation: None,
                });
            }
            if !meta.file_type().is_file() {
                return Err(SetupError::new(format!(
                    "refusing to overwrite non-file at {}",
                    dest_file.display()
                )));
            }
            true
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => {
            return Err(SetupError::new(format!(
                "cannot inspect {}: {e}",
                dest_file.display()
            )));
        }
    };

    let needs_write = !file_matches(dest_file, file)?;
    if needs_write && !check {
        atomic_write_asset(dest_file, file)?;
    }

    let status = if !existed {
        if check {
            ComponentStatus::WouldInstall
        } else {
            ComponentStatus::Installed
        }
    } else if needs_write {
        if check {
            ComponentStatus::WouldUpdate
        } else {
            ComponentStatus::Updated
        }
    } else {
        ComponentStatus::Unchanged
    };

    Ok(ComponentReport {
        component,
        path: dest_file.to_path_buf(),
        status,
        reason: None,
        written: usize::from(needs_write),
        removed: 0,
        validation: None,
    })
}
