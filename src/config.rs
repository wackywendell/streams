//! Strict host-local settings and identity primitives. No backend is opened here.
//!
//! Environment and working directory are explicit inputs; reads never create state.
//! Settings follow Stow-managed symlinks; host and lock files reject symlinks.
//! Writers share a non-reentrant durable config lock.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::ffi::{CStr, CString};
use std::fs;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use strum::{AsRefStr, Display, EnumIter, EnumString, VariantNames};
use unicode_general_category::{GeneralCategory, get_general_category};
use uuid::Uuid;

use crate::file_io;
use crate::frontend::{FrontendId, FrontendMode};
use crate::model::NamingMode;
use crate::storage::StorageError;

#[cfg(test)]
mod tests;

/// Settable and unsettable dotted paths in `config.toml`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, EnumString, Display, AsRefStr, EnumIter)]
pub enum ConfigKey {
    #[strum(serialize = "catalog.root")]
    CatalogRoot,
    #[strum(serialize = "frontend.mode")]
    FrontendMode,
    #[strum(serialize = "naming.stream")]
    StreamNaming,
    #[strum(serialize = "naming.session")]
    SessionNaming,
    #[strum(serialize = "lifecycle.decay_days")]
    LifecycleDecayDays,
    #[strum(serialize = "sync.auto_interval_minutes")]
    SyncAutoIntervalMinutes,
    #[strum(serialize = "herdr.viewer.mode")]
    HerdrViewerMode,
    #[strum(serialize = "herdr.viewer.remote_mode")]
    HerdrViewerRemoteMode,
    #[strum(serialize = "herdr.viewer.placement")]
    HerdrViewerPlacement,
    #[strum(serialize = "herdr.naming.tab")]
    HerdrNamingTab,
    #[strum(serialize = "herdr.naming.workspace")]
    HerdrNamingWorkspace,
    #[strum(serialize = "herdr.cards.auto_open")]
    HerdrCardsAutoOpen,
    #[strum(serialize = "herdr.timeout_ms")]
    HerdrTimeoutMs,
    #[strum(serialize = "herdr.pane_height_fraction")]
    HerdrPaneHeightFraction,
    #[strum(serialize = "pi.command")]
    PiCommand,
    #[strum(serialize = "pi.naming.session")]
    PiNamingSession,
    #[strum(serialize = "pi.naming.import_edits")]
    PiNamingImportEdits,
    #[strum(serialize = "pi.reporting.mode")]
    PiReportingMode,
    #[strum(serialize = "pi.reporting.enrollment")]
    PiReportingEnrollment,
    #[strum(serialize = "pi.reporting.frequency")]
    PiReportingFrequency,
    #[strum(serialize = "pi.reporting.context")]
    PiReportingContext,
    #[strum(serialize = "pi.reporting.model")]
    PiReportingModel,
    #[strum(serialize = "pi.reporting.model.provider")]
    PiReportingModelProvider,
    #[strum(serialize = "pi.reporting.model.id")]
    PiReportingModelId,
    #[strum(serialize = "pi.reporting.session_logging")]
    PiReportingSessionLogging,
    #[strum(serialize = "pi.reporting.debug_commands")]
    PiReportingDebugCommands,
    #[strum(serialize = "agy.command")]
    AgyCommand,
    #[strum(serialize = "agy.naming.session")]
    AgyNamingSession,
    #[strum(serialize = "agy.reporting.mode")]
    AgyReportingMode,
    #[strum(serialize = "agy.reporting.enrollment")]
    AgyReportingEnrollment,
    #[strum(serialize = "agy.reporting.frequency")]
    AgyReportingFrequency,
    #[strum(serialize = "agy.reporting.context")]
    AgyReportingContext,
    #[strum(serialize = "agy.reporting.model")]
    AgyReportingModel,
    #[strum(serialize = "agy.reporting.session_logging")]
    AgyReportingSessionLogging,
    #[strum(serialize = "claude.command")]
    ClaudeCommand,
    #[strum(serialize = "codex.command")]
    CodexCommand,
}

/// Readable config paths (tables or leaves) accepted by `streams config get`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, EnumString, Display, AsRefStr, EnumIter)]
pub enum ConfigSection {
    #[strum(serialize = "catalog")]
    Catalog,
    #[strum(serialize = "frontend")]
    Frontend,
    #[strum(serialize = "naming")]
    Naming,
    #[strum(serialize = "lifecycle")]
    Lifecycle,
    #[strum(serialize = "sync")]
    Sync,
    #[strum(serialize = "herdr")]
    Herdr,
    #[strum(serialize = "herdr.viewer")]
    HerdrViewer,
    #[strum(serialize = "herdr.naming")]
    HerdrNaming,
    #[strum(serialize = "herdr.cards")]
    HerdrCards,
    #[strum(serialize = "pi")]
    Pi,
    #[strum(serialize = "pi.naming")]
    PiNaming,
    #[strum(serialize = "pi.reporting")]
    PiReporting,
    #[strum(serialize = "agy")]
    Agy,
    #[strum(serialize = "agy.naming")]
    AgyNaming,
    #[strum(serialize = "agy.reporting")]
    AgyReporting,
    #[strum(serialize = "claude")]
    Claude,
    #[strum(serialize = "codex")]
    Codex,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfigPath {
    Section(ConfigSection),
    Key(ConfigKey),
}

impl std::str::FromStr for ConfigPath {
    type Err = ConfigError;

    fn from_str(s: &str) -> Result<Self> {
        if let Ok(key) = s.parse::<ConfigKey>() {
            return Ok(Self::Key(key));
        }
        if let Ok(section) = s.parse::<ConfigSection>() {
            return Ok(Self::Section(section));
        }
        Err(invalid(format!("unknown streams config key: {s}")))
    }
}

impl std::fmt::Display for ConfigPath {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Section(section) => write!(f, "{section}"),
            Self::Key(key) => write!(f, "{key}"),
        }
    }
}

/// Validation and filesystem failures retain uncertain-write evidence from storage.
#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error("{0}")]
    Invalid(String),
    #[error(transparent)]
    Storage(#[from] StorageError),
    #[error(transparent)]
    Io(#[from] std::io::Error),
}

type Result<T> = std::result::Result<T, ConfigError>;
fn invalid(message: impl Into<String>) -> ConfigError {
    ConfigError::Invalid(message.into())
}

#[derive(
    Debug,
    Default,
    Clone,
    Copy,
    PartialEq,
    Eq,
    Serialize,
    EnumString,
    VariantNames,
    Display,
    AsRefStr,
)]
#[serde(rename_all = "lowercase")]
#[strum(serialize_all = "lowercase")]
pub enum ViewerMode {
    #[default]
    Editor,
    Less,
    Hunk,
    Native,
    System,
}
crate::codec::deserialize_string_enum!(ViewerMode);

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Serialize, EnumString, VariantNames, Display, AsRefStr,
)]
#[serde(rename_all = "lowercase")]
#[strum(serialize_all = "lowercase")]
pub enum RemoteViewerMode {
    Editor,
    Less,
    Hunk,
    Native,
}
crate::codec::deserialize_string_enum!(RemoteViewerMode);

#[derive(
    Debug,
    Default,
    Clone,
    Copy,
    PartialEq,
    Eq,
    Serialize,
    EnumString,
    VariantNames,
    Display,
    AsRefStr,
)]
#[serde(rename_all = "kebab-case")]
#[strum(serialize_all = "kebab-case")]
pub enum ViewerPlacement {
    #[default]
    PaneRight,
    PaneDown,
    Tab,
    Floating,
}
crate::codec::deserialize_string_enum!(ViewerPlacement);

#[derive(
    Debug,
    Default,
    Clone,
    Copy,
    PartialEq,
    Eq,
    Serialize,
    EnumString,
    VariantNames,
    Display,
    AsRefStr,
)]
#[serde(rename_all = "lowercase")]
#[strum(serialize_all = "lowercase")]
pub enum ReportingContext {
    #[default]
    Trimmed,
    Full,
}
crate::codec::deserialize_string_enum!(ReportingContext);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReportingModel {
    pub provider: String,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct HerdrSettings {
    pub viewer_mode: ViewerMode,
    pub viewer_remote_mode: Option<RemoteViewerMode>,
    pub viewer_placement: ViewerPlacement,
    pub tab_naming: bool,
    pub workspace_naming: bool,
    pub cards_auto_open: CardMode,
    pub timeout_ms: u32,
    pub pane_height_fraction: f64,
}

impl Default for HerdrSettings {
    fn default() -> Self {
        Self {
            viewer_mode: ViewerMode::Editor,
            viewer_remote_mode: None,
            viewer_placement: ViewerPlacement::PaneRight,
            tab_naming: true,
            workspace_naming: true,
            cards_auto_open: CardMode::Automatic,
            timeout_ms: 3000,
            pane_height_fraction: 0.2,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PiSettings {
    pub command: String,
    pub session_naming: bool,
    pub import_edits: bool,
    pub reporting_mode: NamingMode,
    pub enrollment: NamingMode,
    pub frequency: u32,
    pub context: ReportingContext,
    pub model: Option<ReportingModel>,
    pub session_logging: bool,
    pub debug_commands: bool,
}

impl Default for PiSettings {
    fn default() -> Self {
        Self {
            command: "pi".into(),
            session_naming: true,
            import_edits: true,
            reporting_mode: NamingMode::Automatic,
            enrollment: NamingMode::Automatic,
            frequency: 1,
            context: ReportingContext::Trimmed,
            model: None,
            session_logging: false,
            debug_commands: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgySettings {
    pub command: String,
    pub session_naming: bool,
    pub reporting_mode: NamingMode,
    pub enrollment: NamingMode,
    pub frequency: u32,
    pub context: ReportingContext,
    pub model: Option<String>,
    pub session_logging: bool,
}

impl Default for AgySettings {
    fn default() -> Self {
        Self {
            command: "agy".into(),
            session_naming: true,
            reporting_mode: NamingMode::Automatic,
            enrollment: NamingMode::Automatic,
            frequency: 1,
            context: ReportingContext::Trimmed,
            model: None,
            session_logging: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaudeSettings {
    pub command: String,
}

impl Default for ClaudeSettings {
    fn default() -> Self {
        Self {
            command: "claude".into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodexSettings {
    pub command: String,
}

impl Default for CodexSettings {
    fn default() -> Self {
        Self {
            command: "codex".into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LifecycleSettings {
    pub decay_days: u32,
}

impl Default for LifecycleSettings {
    fn default() -> Self {
        Self { decay_days: 14 }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncSettings {
    pub auto_interval_minutes: u32,
}

impl Default for SyncSettings {
    fn default() -> Self {
        Self {
            auto_interval_minutes: 10,
        }
    }
}

/// Naming defaults (`naming.stream` and `naming.session`).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct NamingSettings {
    pub stream: NamingMode,
    pub session: NamingMode,
}

/// Effective host-local settings.
#[derive(Debug, Clone, PartialEq)]
pub struct Settings {
    pub catalog_root: PathBuf,
    pub frontend: FrontendMode,
    pub naming: NamingSettings,
    pub lifecycle: LifecycleSettings,
    pub sync: SyncSettings,
    pub herdr: HerdrSettings,
    pub pi: PiSettings,
    pub agy: AgySettings,
    pub claude: ClaudeSettings,
    pub codex: CodexSettings,
}

#[derive(
    Debug,
    Default,
    Clone,
    Copy,
    PartialEq,
    Eq,
    Serialize,
    EnumString,
    VariantNames,
    strum::Display,
    strum::AsRefStr,
)]
#[serde(rename_all = "lowercase")]
#[strum(serialize_all = "lowercase")]
pub enum CardMode {
    #[default]
    Automatic,
    Manual,
}
crate::codec::deserialize_string_enum!(CardMode);

impl CardMode {
    pub fn resolve(self, global: Self) -> Self {
        if self == Self::Automatic && global == Self::Automatic {
            Self::Automatic
        } else {
            Self::Manual
        }
    }
}

/// An immutable environment snapshot and the paths derived from it.
#[derive(Debug, Clone)]
pub struct Config {
    home: PathBuf,
    config_path: PathBuf,
    data_home: PathBuf,
    state_home: PathBuf,
}

impl Config {
    /// Resolve HOME/XDG values without consulting or mutating the process environment.
    /// Relative config/state paths use the supplied absolute working directory.
    /// A relative XDG_DATA_HOME default fails settings validation unless root is overridden.
    pub fn new(environment: &BTreeMap<String, String>, cwd: &Path) -> Result<Self> {
        if !cwd.is_absolute() {
            return Err(invalid("working directory must be absolute"));
        }
        let home = environment
            .get("HOME")
            .filter(|v| !v.is_empty())
            .ok_or_else(|| invalid("HOME must be supplied explicitly"))?;
        let home = PathBuf::from(home);
        if !home.is_absolute() || home.as_os_str().as_encoded_bytes().contains(&0) {
            return Err(invalid(
                "HOME must be an absolute path without NUL characters",
            ));
        }
        let xdg = |name: &str, fallback: PathBuf| -> Result<PathBuf> {
            let path = environment
                .get(name)
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
                .unwrap_or(fallback);
            if path.as_os_str().as_encoded_bytes().contains(&0) {
                return Err(invalid("XDG paths must not contain NUL characters"));
            }
            Ok(if path.is_absolute() {
                path
            } else {
                cwd.join(path)
            })
        };
        let config_home = xdg("XDG_CONFIG_HOME", home.join(".config"))?;
        let data_home = environment
            .get("XDG_DATA_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".local/share"));
        Ok(Self {
            state_home: xdg("XDG_STATE_HOME", home.join(".local/state"))?,
            config_path: config_home.join("streams/config.toml"),
            data_home,
            home,
        })
    }

    pub fn config_path(&self) -> &Path {
        &self.config_path
    }
    pub fn host_path(&self) -> PathBuf {
        self.config_path.with_file_name("host.json")
    }

    /// Bind runtime state to an already-open catalog instead of reloading mutable settings.
    pub fn runtime_state_dir_for(&self, root: &Path) -> Result<PathBuf> {
        let root = resolve_path(root)?;
        Ok(self.state_home.join("streams/catalogs").join(format!(
            "{:x}",
            Sha256::digest(path_text(&root)?.as_bytes())
        )))
    }

    /// Return only configured values from `config.toml` after validating the entire nested schema.
    pub fn read_overrides_toml(&self) -> Result<toml::Table> {
        let path = resolve_path(&self.config_path)?;
        let bytes = file_io::read_bytes(&path)?;
        let Some(bytes) = bytes else {
            if self.config_path.is_symlink() {
                return Err(invalid("broken config symlink"));
            }
            return Ok(toml::Table::new());
        };
        let text =
            std::str::from_utf8(&bytes).map_err(|_| invalid("config.toml must be valid UTF-8"))?;
        let table: toml::Table = toml::from_str(text).map_err(|e| {
            invalid(format!(
                "invalid TOML in {}: {e}",
                self.config_path.display()
            ))
        })?;
        self.validate_overrides_toml(table)
    }

    /// Return only configured values as JSON for callers and existing tests.
    pub fn read_overrides(&self) -> Result<Value> {
        toml_table_to_json(&self.read_overrides_toml()?)
    }

    fn validate_overrides_toml(&self, mut table: toml::Table) -> Result<toml::Table> {
        let sections: Vec<String> = table.keys().cloned().collect();
        for section in sections {
            if section.parse::<ConfigSection>().is_err() {
                return Err(invalid(format!("invalid config section: {section}")));
            }
            let value = table.get_mut(&section).expect("key exists");
            let subtable = value
                .as_table_mut()
                .ok_or_else(|| invalid(format!("config section {section} must be a table")))?;
            self.validate_section_table(&section, subtable)?;
        }
        Ok(table)
    }

    fn validate_section_table(&self, prefix: &str, table: &mut toml::Table) -> Result<()> {
        let keys: Vec<String> = table.keys().cloned().collect();
        for name in keys {
            let wire = format!("{prefix}.{name}");
            let entry = table.get_mut(&name).expect("key exists");
            if wire.parse::<ConfigSection>().is_ok() {
                let sub = entry
                    .as_table_mut()
                    .ok_or_else(|| invalid(format!("config section {wire} must be a table")))?;
                self.validate_section_table(&wire, sub)?;
            } else if let Ok(key) = wire.parse::<ConfigKey>() {
                *entry = self.validate_toml_value(key, entry.clone())?;
            } else {
                return Err(invalid(format!("unknown streams config key: {wire}")));
            }
        }
        Ok(())
    }

    pub fn load(&self) -> Result<Settings> {
        let data = self.read_overrides_toml()?;
        let get_str = |key: &str| lookup_toml(&data, key).and_then(toml::Value::as_str);
        let get_bool = |key: &str, default: bool| {
            lookup_toml(&data, key)
                .and_then(toml::Value::as_bool)
                .unwrap_or(default)
        };
        let get_u32 = |key: &str, default: u32| {
            lookup_toml(&data, key)
                .and_then(toml::Value::as_integer)
                .map(|v| v as u32)
                .unwrap_or(default)
        };
        fn get_parsed<T: std::str::FromStr>(
            data: &toml::Table,
            key: &str,
            default: T,
        ) -> Result<T> {
            match lookup_toml(data, key).and_then(toml::Value::as_str) {
                Some(raw) => raw.parse().map_err(|_| invalid(format!("invalid {key}"))),
                None => Ok(default),
            }
        }

        let root_val = match lookup_toml(&data, "catalog.root") {
            Some(v) => v.clone(),
            None => toml::Value::String(path_text(&self.data_home.join("streams/catalog"))?.into()),
        };
        let root_val = self.validate_toml_value(ConfigKey::CatalogRoot, root_val)?;
        let frontend = match get_str("frontend.mode").unwrap_or("auto") {
            "auto" => FrontendMode::Auto,
            "none" => FrontendMode::None,
            name => FrontendMode::Explicit(
                name.parse()
                    .map_err(|_| invalid("frontend.mode must be auto, none, herdr, cmux or hc"))?,
            ),
        };

        let naming = NamingSettings {
            stream: get_parsed(&data, "naming.stream", NamingMode::Automatic)?,
            session: get_parsed(&data, "naming.session", NamingMode::Automatic)?,
        };
        let lifecycle = LifecycleSettings {
            decay_days: get_u32(
                "lifecycle.decay_days",
                LifecycleSettings::default().decay_days,
            ),
        };
        let sync = SyncSettings {
            auto_interval_minutes: get_u32(
                "sync.auto_interval_minutes",
                SyncSettings::default().auto_interval_minutes,
            ),
        };

        let herdr_defaults = HerdrSettings::default();
        let viewer_remote_mode = lookup_toml(&data, "herdr.viewer.remote_mode")
            .and_then(toml::Value::as_str)
            .map(|raw| {
                raw.parse::<RemoteViewerMode>()
                    .map_err(|_| invalid("invalid herdr.viewer.remote_mode"))
            })
            .transpose()?;
        let herdr = HerdrSettings {
            viewer_mode: get_parsed(&data, "herdr.viewer.mode", herdr_defaults.viewer_mode)?,
            viewer_remote_mode,
            viewer_placement: get_parsed(
                &data,
                "herdr.viewer.placement",
                herdr_defaults.viewer_placement,
            )?,
            tab_naming: get_bool("herdr.naming.tab", herdr_defaults.tab_naming),
            workspace_naming: get_bool("herdr.naming.workspace", herdr_defaults.workspace_naming),
            cards_auto_open: get_parsed(
                &data,
                "herdr.cards.auto_open",
                herdr_defaults.cards_auto_open,
            )?,
            timeout_ms: get_u32("herdr.timeout_ms", herdr_defaults.timeout_ms),
            pane_height_fraction: lookup_toml(&data, "herdr.pane_height_fraction")
                .and_then(toml::Value::as_float)
                .unwrap_or(herdr_defaults.pane_height_fraction),
        };

        let pi_defaults = PiSettings::default();
        let model = lookup_toml(&data, "pi.reporting.model").map(|value| {
            let table = value.as_table().expect("validated model table");
            ReportingModel {
                provider: table["provider"].as_str().expect("validated").into(),
                id: table["id"].as_str().expect("validated").into(),
            }
        });
        let pi = PiSettings {
            command: get_str("pi.command")
                .map(str::to_owned)
                .unwrap_or(pi_defaults.command),
            session_naming: get_bool("pi.naming.session", pi_defaults.session_naming),
            import_edits: get_bool("pi.naming.import_edits", pi_defaults.import_edits),
            reporting_mode: get_parsed(&data, "pi.reporting.mode", pi_defaults.reporting_mode)?,
            enrollment: get_parsed(&data, "pi.reporting.enrollment", pi_defaults.enrollment)?,
            frequency: get_u32("pi.reporting.frequency", pi_defaults.frequency),
            context: get_parsed(&data, "pi.reporting.context", pi_defaults.context)?,
            model,
            session_logging: get_bool("pi.reporting.session_logging", pi_defaults.session_logging),
            debug_commands: get_bool("pi.reporting.debug_commands", pi_defaults.debug_commands),
        };

        let agy_defaults = AgySettings::default();
        let agy = AgySettings {
            command: get_str("agy.command")
                .map(str::to_owned)
                .unwrap_or(agy_defaults.command),
            session_naming: get_bool("agy.naming.session", agy_defaults.session_naming),
            reporting_mode: get_parsed(&data, "agy.reporting.mode", agy_defaults.reporting_mode)?,
            enrollment: get_parsed(&data, "agy.reporting.enrollment", agy_defaults.enrollment)?,
            frequency: get_u32("agy.reporting.frequency", agy_defaults.frequency),
            context: get_parsed(&data, "agy.reporting.context", agy_defaults.context)?,
            model: get_str("agy.reporting.model").map(str::to_owned),
            session_logging: get_bool(
                "agy.reporting.session_logging",
                agy_defaults.session_logging,
            ),
        };

        let claude = ClaudeSettings {
            command: get_str("claude.command")
                .map(str::to_owned)
                .unwrap_or_else(|| ClaudeSettings::default().command),
        };
        let codex = CodexSettings {
            command: get_str("codex.command")
                .map(str::to_owned)
                .unwrap_or_else(|| CodexSettings::default().command),
        };

        Ok(Settings {
            catalog_root: PathBuf::from(root_val.as_str().expect("validated string")),
            frontend,
            naming,
            lifecycle,
            sync,
            herdr,
            pi,
            agy,
            claude,
            codex,
        })
    }

    /// Effective settings as a TOML table, including defaults for unspecified keys.
    pub fn values_toml(&self) -> Result<toml::Table> {
        let s = self.load()?;
        let frontend_mode = match s.frontend {
            FrontendMode::Auto => "auto".into(),
            FrontendMode::None => "none".into(),
            FrontendMode::Explicit(id) => id.to_string(),
        };
        let cards_auto_open = match s.herdr.cards_auto_open {
            CardMode::Automatic => "automatic",
            CardMode::Manual => "manual",
        };

        let mut root = toml::Table::new();
        let mut set_str = |k: &str, v: String| insert_toml(&mut root, k, toml::Value::String(v));
        set_str("catalog.root", path_text(&s.catalog_root)?.into());
        set_str("frontend.mode", frontend_mode);
        set_str("naming.stream", s.naming.stream.as_ref().into());
        set_str("naming.session", s.naming.session.as_ref().into());
        insert_toml(
            &mut root,
            "lifecycle.decay_days",
            toml::Value::Integer(i64::from(s.lifecycle.decay_days)),
        );
        insert_toml(
            &mut root,
            "sync.auto_interval_minutes",
            toml::Value::Integer(i64::from(s.sync.auto_interval_minutes)),
        );

        insert_toml(
            &mut root,
            "herdr.viewer.mode",
            toml::Value::String(s.herdr.viewer_mode.as_ref().into()),
        );
        if let Some(remote_mode) = s.herdr.viewer_remote_mode {
            insert_toml(
                &mut root,
                "herdr.viewer.remote_mode",
                toml::Value::String(remote_mode.as_ref().into()),
            );
        }
        insert_toml(
            &mut root,
            "herdr.viewer.placement",
            toml::Value::String(s.herdr.viewer_placement.as_ref().into()),
        );
        insert_toml(
            &mut root,
            "herdr.naming.tab",
            toml::Value::Boolean(s.herdr.tab_naming),
        );
        insert_toml(
            &mut root,
            "herdr.naming.workspace",
            toml::Value::Boolean(s.herdr.workspace_naming),
        );
        insert_toml(
            &mut root,
            "herdr.cards.auto_open",
            toml::Value::String(cards_auto_open.into()),
        );
        insert_toml(
            &mut root,
            "herdr.timeout_ms",
            toml::Value::Integer(i64::from(s.herdr.timeout_ms)),
        );
        insert_toml(
            &mut root,
            "herdr.pane_height_fraction",
            toml::Value::Float(s.herdr.pane_height_fraction),
        );

        insert_toml(&mut root, "pi.command", toml::Value::String(s.pi.command));
        insert_toml(
            &mut root,
            "pi.naming.session",
            toml::Value::Boolean(s.pi.session_naming),
        );
        insert_toml(
            &mut root,
            "pi.naming.import_edits",
            toml::Value::Boolean(s.pi.import_edits),
        );
        insert_toml(
            &mut root,
            "pi.reporting.mode",
            toml::Value::String(s.pi.reporting_mode.as_ref().into()),
        );
        insert_toml(
            &mut root,
            "pi.reporting.enrollment",
            toml::Value::String(s.pi.enrollment.as_ref().into()),
        );
        insert_toml(
            &mut root,
            "pi.reporting.frequency",
            toml::Value::Integer(i64::from(s.pi.frequency)),
        );
        insert_toml(
            &mut root,
            "pi.reporting.context",
            toml::Value::String(s.pi.context.as_ref().into()),
        );
        if let Some(model) = s.pi.model {
            insert_toml(
                &mut root,
                "pi.reporting.model.provider",
                toml::Value::String(model.provider),
            );
            insert_toml(
                &mut root,
                "pi.reporting.model.id",
                toml::Value::String(model.id),
            );
        }
        insert_toml(
            &mut root,
            "pi.reporting.session_logging",
            toml::Value::Boolean(s.pi.session_logging),
        );
        insert_toml(
            &mut root,
            "pi.reporting.debug_commands",
            toml::Value::Boolean(s.pi.debug_commands),
        );

        insert_toml(&mut root, "agy.command", toml::Value::String(s.agy.command));
        insert_toml(
            &mut root,
            "agy.naming.session",
            toml::Value::Boolean(s.agy.session_naming),
        );
        insert_toml(
            &mut root,
            "agy.reporting.mode",
            toml::Value::String(s.agy.reporting_mode.as_ref().into()),
        );
        insert_toml(
            &mut root,
            "agy.reporting.enrollment",
            toml::Value::String(s.agy.enrollment.as_ref().into()),
        );
        insert_toml(
            &mut root,
            "agy.reporting.frequency",
            toml::Value::Integer(i64::from(s.agy.frequency)),
        );
        insert_toml(
            &mut root,
            "agy.reporting.context",
            toml::Value::String(s.agy.context.as_ref().into()),
        );
        if let Some(model) = s.agy.model {
            insert_toml(&mut root, "agy.reporting.model", toml::Value::String(model));
        }
        insert_toml(
            &mut root,
            "agy.reporting.session_logging",
            toml::Value::Boolean(s.agy.session_logging),
        );

        insert_toml(
            &mut root,
            "claude.command",
            toml::Value::String(s.claude.command),
        );
        insert_toml(
            &mut root,
            "codex.command",
            toml::Value::String(s.codex.command),
        );

        Ok(root)
    }

    /// Effective settings as JSON, including defaults for unspecified keys.
    pub fn values(&self) -> Result<Value> {
        toml_table_to_json(&self.values_toml()?)
    }

    pub fn get(&self, key: ConfigKey) -> Result<Value> {
        self.get_path(ConfigPath::Key(key))
    }

    pub fn get_path_toml(&self, path: ConfigPath) -> Result<toml::Value> {
        let table = self.values_toml()?;
        let dotted = path.to_string();
        lookup_toml(&table, &dotted)
            .cloned()
            .ok_or_else(|| invalid(format!("{dotted} is not set")))
    }

    pub fn get_path(&self, path: ConfigPath) -> Result<Value> {
        toml_value_to_json(&self.get_path_toml(path)?)
    }

    /// Validate before locking, then atomically preserve every other configured key.
    pub fn set(&self, key: ConfigKey, text: &str) -> Result<()> {
        let value = self.parse_toml_value(key, text)?;
        self.with_lock(|lock| lock.set_toml_value(key, value))
    }

    /// Remove a key or optional table from `config.toml` under lock so it reverts to default.
    pub fn unset(&self, key: ConfigKey) -> Result<()> {
        if matches!(
            key,
            ConfigKey::PiReportingModelProvider | ConfigKey::PiReportingModelId
        ) {
            return Err(invalid(
                "cannot unset only one field of pi.reporting.model; unset pi.reporting.model instead",
            ));
        }
        self.with_lock(|lock| lock.unset_key(key))
    }

    /// Acquire the non-reentrant writer lock. Do not call locking Config methods
    /// while holding this guard; use the guard's methods instead.
    pub fn lock(&self) -> Result<ConfigLock<'_>> {
        let directory = self.config_path.parent().expect("config parent");
        let file = file_io::lock(&directory.join(".catalog-config.lock"))?;
        Ok(ConfigLock {
            config: self,
            _file: file,
        })
    }

    /// Keep host and later catalog-marker decisions inside this same lock scope.
    pub fn with_lock<T>(&self, f: impl FnOnce(&mut ConfigLock<'_>) -> Result<T>) -> Result<T> {
        f(&mut self.lock()?)
    }

    /// Read the existing identity without creating state or acquiring the writer lock.
    pub fn host_identity(&self) -> Result<HostIdentity> {
        self.read_host()?.ok_or_else(missing_host)
    }

    fn read_host(&self) -> Result<Option<HostIdentity>> {
        read_json(&self.host_path())?
            .map(|data| {
                let wire: HostWire = serde_json::from_value(data).map_err(|e| {
                    invalid(format!(
                        "invalid host identity: {e}; restore host.json, do not regenerate it"
                    ))
                })?;
                if wire.version != 1 {
                    return Err(invalid("unsupported host identity version"));
                }
                HostIdentity::parse(&wire.id)
            })
            .transpose()
    }

    fn parse_toml_value(&self, key: ConfigKey, text: &str) -> Result<toml::Value> {
        let value = match key {
            ConfigKey::HerdrNamingTab
            | ConfigKey::HerdrNamingWorkspace
            | ConfigKey::PiNamingSession
            | ConfigKey::PiNamingImportEdits
            | ConfigKey::PiReportingSessionLogging
            | ConfigKey::PiReportingDebugCommands
            | ConfigKey::AgyNamingSession
            | ConfigKey::AgyReportingSessionLogging => match text {
                "true" => toml::Value::Boolean(true),
                "false" => toml::Value::Boolean(false),
                _ => return Err(invalid(format!("{key} must be true or false"))),
            },
            ConfigKey::LifecycleDecayDays => {
                let parsed: i64 = text
                    .parse()
                    .map_err(|_| invalid("lifecycle.decay_days must be an integer >= 0"))?;
                toml::Value::Integer(parsed)
            }
            ConfigKey::SyncAutoIntervalMinutes => {
                let parsed: i64 = text
                    .parse()
                    .map_err(|_| invalid("sync.auto_interval_minutes must be an integer >= 0"))?;
                toml::Value::Integer(parsed)
            }
            ConfigKey::HerdrTimeoutMs => {
                let parsed: i64 = text
                    .parse()
                    .map_err(|_| invalid("herdr.timeout_ms must be a positive integer"))?;
                toml::Value::Integer(parsed)
            }
            ConfigKey::PiReportingFrequency | ConfigKey::AgyReportingFrequency => {
                let parsed: i64 = text
                    .parse()
                    .map_err(|_| invalid(format!("{key} must be an integer >= 1")))?;
                toml::Value::Integer(parsed)
            }
            ConfigKey::HerdrPaneHeightFraction => {
                let parsed: f64 = text.parse().map_err(|_| {
                    invalid("herdr.pane_height_fraction must be a number between 0 and 1")
                })?;
                toml::Value::Float(parsed)
            }
            ConfigKey::PiReportingModel => {
                let Some((provider, id)) = text.split_once('/') else {
                    return Err(invalid(
                        "pi.reporting.model must be formatted as <provider>/<id>",
                    ));
                };
                let mut table = toml::Table::new();
                table.insert("provider".into(), toml::Value::String(provider.into()));
                table.insert("id".into(), toml::Value::String(id.into()));
                toml::Value::Table(table)
            }
            _ => toml::Value::String(text.into()),
        };
        self.validate_toml_value(key, value)
    }

    fn validate_toml_value(&self, key: ConfigKey, value: toml::Value) -> Result<toml::Value> {
        fn text(key: ConfigKey, v: &toml::Value) -> Result<&str> {
            v.as_str()
                .filter(|s| !s.trim().is_empty() && !s.contains('\0'))
                .ok_or_else(|| {
                    invalid(format!(
                        "{key} must be a nonempty string without NUL characters"
                    ))
                })
        }
        match key {
            ConfigKey::FrontendMode => {
                let mode = text(key, &value)?;
                if !matches!(mode, "auto" | "none") && mode.parse::<FrontendId>().is_err() {
                    return Err(invalid(format!(
                        "{key} must be auto, none, herdr, cmux or hc"
                    )));
                }
                Ok(value)
            }
            ConfigKey::StreamNaming
            | ConfigKey::SessionNaming
            | ConfigKey::PiReportingMode
            | ConfigKey::PiReportingEnrollment
            | ConfigKey::AgyReportingMode
            | ConfigKey::AgyReportingEnrollment => {
                text(key, &value)?
                    .parse::<NamingMode>()
                    .map_err(|_| invalid(format!("{key} must be automatic or manual")))?;
                Ok(value)
            }
            ConfigKey::HerdrCardsAutoOpen => match text(key, &value)?.parse::<CardMode>() {
                Ok(CardMode::Automatic | CardMode::Manual) => Ok(value),
                _ => Err(invalid("herdr.cards.auto_open must be automatic or manual")),
            },
            ConfigKey::CatalogRoot => {
                let path = expanduser(text(key, &value)?, &self.home)?;
                if !path.is_absolute() {
                    return Err(invalid(
                        "catalog.root must be an absolute path (or start with ~/)",
                    ));
                }
                Ok(toml::Value::String(path_text(&path)?.into()))
            }
            ConfigKey::PiCommand
            | ConfigKey::AgyCommand
            | ConfigKey::ClaudeCommand
            | ConfigKey::CodexCommand => {
                let raw = text(key, &value)?;
                validate_model_part(key.as_ref(), raw)?;
                if raw.starts_with('~') {
                    let expanded = expanduser(raw, &self.home)?;
                    Ok(toml::Value::String(path_text(&expanded)?.into()))
                } else {
                    Ok(value)
                }
            }
            ConfigKey::HerdrViewerMode => {
                text(key, &value)?.parse::<ViewerMode>().map_err(|_| {
                    invalid("herdr.viewer.mode must be editor, less, hunk, native, or system")
                })?;
                Ok(value)
            }
            ConfigKey::HerdrViewerRemoteMode => {
                text(key, &value)?
                    .parse::<RemoteViewerMode>()
                    .map_err(|_| {
                        invalid("herdr.viewer.remote_mode must be editor, less, hunk, or native")
                    })?;
                Ok(value)
            }
            ConfigKey::HerdrViewerPlacement => {
                text(key, &value)?.parse::<ViewerPlacement>().map_err(|_| {
                    invalid(
                        "herdr.viewer.placement must be pane-right, pane-down, tab, or floating",
                    )
                })?;
                Ok(value)
            }
            ConfigKey::HerdrNamingTab
            | ConfigKey::HerdrNamingWorkspace
            | ConfigKey::PiNamingSession
            | ConfigKey::PiNamingImportEdits
            | ConfigKey::PiReportingSessionLogging
            | ConfigKey::PiReportingDebugCommands
            | ConfigKey::AgyNamingSession
            | ConfigKey::AgyReportingSessionLogging => {
                if !value.is_bool() {
                    return Err(invalid(format!("{key} must be a boolean")));
                }
                Ok(value)
            }
            ConfigKey::LifecycleDecayDays => {
                let Some(n) = value.as_integer() else {
                    return Err(invalid("lifecycle.decay_days must be an integer"));
                };
                if n < 0 || u32::try_from(n).is_err() {
                    return Err(invalid("lifecycle.decay_days must be an integer >= 0"));
                }
                Ok(value)
            }
            ConfigKey::SyncAutoIntervalMinutes => {
                let Some(n) = value.as_integer() else {
                    return Err(invalid("sync.auto_interval_minutes must be an integer"));
                };
                if n < 0 || u32::try_from(n).is_err() {
                    return Err(invalid(
                        "sync.auto_interval_minutes must be an integer >= 0",
                    ));
                }
                Ok(value)
            }
            ConfigKey::HerdrTimeoutMs => {
                let Some(n) = value.as_integer() else {
                    return Err(invalid("herdr.timeout_ms must be an integer"));
                };
                if !(1..=2_147_483_647).contains(&n) {
                    return Err(invalid(
                        "herdr.timeout_ms must be an integer between 1 and 2147483647",
                    ));
                }
                Ok(value)
            }
            ConfigKey::HerdrPaneHeightFraction => {
                let Some(f) = value.as_float() else {
                    return Err(invalid("herdr.pane_height_fraction must be a float"));
                };
                if !(f.is_finite() && 0.0 < f && f < 1.0) {
                    return Err(invalid(
                        "herdr.pane_height_fraction must be strictly between 0 and 1",
                    ));
                }
                Ok(value)
            }
            ConfigKey::PiReportingFrequency | ConfigKey::AgyReportingFrequency => {
                let Some(n) = value.as_integer() else {
                    return Err(invalid(format!("{key} must be an integer")));
                };
                if n < 1 || u32::try_from(n).is_err() {
                    return Err(invalid(format!("{key} must be an integer >= 1")));
                }
                Ok(value)
            }
            ConfigKey::PiReportingContext | ConfigKey::AgyReportingContext => {
                text(key, &value)?
                    .parse::<ReportingContext>()
                    .map_err(|_| invalid(format!("{key} must be trimmed or full")))?;
                Ok(value)
            }
            ConfigKey::PiReportingModel => {
                let table = value.as_table().ok_or_else(|| {
                    invalid("pi.reporting.model must be a table with provider and id")
                })?;
                for k in table.keys() {
                    if k != "provider" && k != "id" {
                        return Err(invalid(format!(
                            "unknown streams config key: pi.reporting.model.{k}"
                        )));
                    }
                }
                let provider = table
                    .get("provider")
                    .and_then(toml::Value::as_str)
                    .ok_or_else(|| invalid("pi.reporting.model requires both provider and id"))?;
                let id = table
                    .get("id")
                    .and_then(toml::Value::as_str)
                    .ok_or_else(|| invalid("pi.reporting.model requires both provider and id"))?;
                validate_model_part("pi.reporting.model.provider", provider)?;
                validate_model_part("pi.reporting.model.id", id)?;
                Ok(value)
            }
            ConfigKey::PiReportingModelProvider
            | ConfigKey::PiReportingModelId
            | ConfigKey::AgyReportingModel => {
                let s = value
                    .as_str()
                    .ok_or_else(|| invalid(format!("{key} must be a non-empty string")))?;
                validate_model_part(key.as_ref(), s)?;
                Ok(value)
            }
        }
    }
}

fn validate_model_part(field: &str, value: &str) -> Result<()> {
    if value.trim().is_empty()
        || value.trim() != value
        || value.chars().any(|c| {
            matches!(
                get_general_category(c),
                GeneralCategory::Control | GeneralCategory::Format
            )
        })
    {
        return Err(invalid(format!(
            "{field} must be a non-empty string without leading/trailing whitespace or control characters"
        )));
    }
    Ok(())
}

/// A held exclusive config lock. Do not reacquire it through Config inside this scope.
pub struct ConfigLock<'a> {
    config: &'a Config,
    _file: file_io::FileLock,
}
impl ConfigLock<'_> {
    pub fn settings(&self) -> Result<Settings> {
        self.config.load()
    }
    pub fn set(&mut self, key: ConfigKey, text: &str) -> Result<()> {
        let value = self.config.parse_toml_value(key, text)?;
        self.set_toml_value(key, value)
    }
    fn set_toml_value(&mut self, key: ConfigKey, value: toml::Value) -> Result<()> {
        let mut data = self.config.read_overrides_toml()?;
        if matches!(
            key,
            ConfigKey::PiReportingModelProvider | ConfigKey::PiReportingModelId
        ) && lookup_toml(&data, "pi.reporting.model").is_none()
        {
            return Err(invalid(
                "pi.reporting.model is unset; set pi.reporting.model <provider>/<id> first",
            ));
        }
        insert_toml(&mut data, key.as_ref(), value);
        let validated = self.config.validate_overrides_toml(data)?;
        let encoded = encode_toml(&validated)?;
        file_io::write_text(&resolve_path(&self.config.config_path)?, &encoded)?;
        Ok(())
    }
    fn unset_key(&mut self, key: ConfigKey) -> Result<()> {
        let mut data = self.config.read_overrides_toml()?;
        let removed = remove_toml(&mut data, key.as_ref());
        if !removed {
            return Ok(());
        }
        let validated = self.config.validate_overrides_toml(data)?;
        let encoded = encode_toml(&validated)?;
        file_io::write_text(&resolve_path(&self.config.config_path)?, &encoded)?;
        Ok(())
    }

    /// Create only for an unmarked catalog, keeping this guard held through later
    /// catalog-marker decisions. Never repair missing or malformed host state.
    pub fn host_identity_for_new_catalog(&mut self) -> Result<HostIdentity> {
        if let Some(identity) = self.config.read_host()? {
            return Ok(identity);
        }
        let root = self.settings()?.catalog_root;
        if root.exists() {
            for entry in fs::read_dir(&root)? {
                let entry = entry?;
                if entry.file_name() != ".catalog.lock" || !entry.file_type()?.is_file() {
                    return Err(missing_host());
                }
            }
        }
        let identity = HostIdentity(Uuid::new_v4().to_string());
        write_json(
            &self.config.host_path(),
            &json!({"version":1,"id":identity.as_str()}),
        )?;
        Ok(identity)
    }
}

pub fn encode_toml(table: &toml::Table) -> Result<String> {
    if table.is_empty() {
        return Ok(String::new());
    }
    let mut rendered =
        toml::to_string_pretty(table).map_err(|e| invalid(format!("cannot encode TOML: {e}")))?;
    if !rendered.ends_with('\n') {
        rendered.push('\n');
    }
    Ok(rendered)
}

fn lookup_toml<'a>(table: &'a toml::Table, dotted: &str) -> Option<&'a toml::Value> {
    let mut parts = dotted.split('.');
    let first = parts.next()?;
    let mut current = table.get(first)?;
    for part in parts {
        current = current.as_table()?.get(part)?;
    }
    Some(current)
}

fn insert_toml(table: &mut toml::Table, dotted: &str, value: toml::Value) {
    let parts: Vec<&str> = dotted.split('.').collect();
    let mut current = table;
    for part in &parts[..parts.len() - 1] {
        let entry = current
            .entry((*part).to_owned())
            .or_insert_with(|| toml::Value::Table(toml::Table::new()));
        current = entry.as_table_mut().expect("validated parent table");
    }
    current.insert((*parts.last().expect("non-empty key")).to_owned(), value);
}

fn remove_toml(table: &mut toml::Table, dotted: &str) -> bool {
    let parts: Vec<&str> = dotted.split('.').collect();
    remove_toml_parts(table, &parts)
}

fn remove_toml_parts(table: &mut toml::Table, parts: &[&str]) -> bool {
    if parts.is_empty() {
        return false;
    }
    if parts.len() == 1 {
        return table.remove(parts[0]).is_some();
    }
    let Some(toml::Value::Table(child)) = table.get_mut(parts[0]) else {
        return false;
    };
    let removed = remove_toml_parts(child, &parts[1..]);
    if removed && child.is_empty() {
        table.remove(parts[0]);
    }
    removed
}

pub fn toml_table_to_json(table: &toml::Table) -> Result<Value> {
    let mut map = serde_json::Map::new();
    for (k, v) in table {
        map.insert(k.clone(), toml_value_to_json(v)?);
    }
    Ok(Value::Object(map))
}

pub fn toml_value_to_json(value: &toml::Value) -> Result<Value> {
    match value {
        toml::Value::String(s) => Ok(Value::String(s.clone())),
        toml::Value::Integer(n) => Ok(json!(n)),
        toml::Value::Float(f) => serde_json::Number::from_f64(*f)
            .map(Value::Number)
            .ok_or_else(|| invalid("non-finite float in TOML")),
        toml::Value::Boolean(b) => Ok(Value::Bool(*b)),
        toml::Value::Table(t) => toml_table_to_json(t),
        toml::Value::Array(_) | toml::Value::Datetime(_) => {
            Err(invalid("unsupported TOML value type"))
        }
    }
}

/// Canonical lowercase, hyphenated UUID. Malformed existing IDs are never normalized.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostIdentity(String);
impl HostIdentity {
    pub fn parse(value: &str) -> Result<Self> {
        let id = Uuid::parse_str(value)
            .map_err(|_| invalid("host identity must be a canonical UUID"))?;
        if id.to_string() != value {
            return Err(invalid("host identity must be a canonical UUID"));
        }
        Ok(Self(value.into()))
    }
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HostWire {
    version: u64,
    id: String,
}

/// Existing version-one marker strategies; no backend is constructed by this module.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Serialize, EnumString, VariantNames, Display, AsRefStr,
)]
#[serde(rename_all = "lowercase")]
#[strum(serialize_all = "lowercase")]
pub enum Strategy {
    None,
    Git,
}

crate::codec::deserialize_string_enum!(Strategy);

fn missing_host() -> ConfigError {
    invalid(
        "host identity is missing; run streams catalog init for a new catalog; restore host.json for an existing catalog",
    )
}
fn read_json(path: &Path) -> Result<Option<Value>> {
    Ok(file_io::read_json(path)?)
}
fn write_json(path: &Path, value: &Value) -> Result<()> {
    Ok(file_io::write_json(path, value)?)
}
fn path_text(path: &Path) -> Result<&str> {
    path.to_str().ok_or_else(|| invalid("path must be UTF-8"))
}

fn expanduser(value: &str, home: &Path) -> Result<PathBuf> {
    if value == "~" {
        return Ok(home.to_path_buf());
    }
    if let Some(rest) = value.strip_prefix("~/") {
        let tail = rest.trim_start_matches('/');
        return Ok(if tail.is_empty() {
            home.to_path_buf()
        } else {
            home.join(tail)
        });
    }
    if let Some(rest) = value.strip_prefix('~') {
        let (name, tail) = rest.split_once('/').unwrap_or((rest, ""));
        let name = CString::new(name).map_err(|_| invalid("invalid user name"))?;
        let mut size = 4096;
        loop {
            let mut buffer = vec![0u8; size];
            let mut entry = std::mem::MaybeUninit::<libc::passwd>::uninit();
            let mut found = std::ptr::null_mut();
            // The reentrant lookup does not use shared passwd storage or HOME.
            let rc = unsafe {
                libc::getpwnam_r(
                    name.as_ptr(),
                    entry.as_mut_ptr(),
                    buffer.as_mut_ptr().cast(),
                    size,
                    &mut found,
                )
            };
            if rc == libc::ERANGE {
                size *= 2;
                continue;
            }
            if rc != 0 || found.is_null() {
                return Err(invalid("cannot resolve home directory"));
            }
            let directory = unsafe { CStr::from_ptr((*found).pw_dir) }
                .to_str()
                .map_err(|_| invalid("home directory must be UTF-8"))?;
            let tail = tail.trim_start_matches('/');
            return Ok(if tail.is_empty() {
                PathBuf::from(directory)
            } else {
                Path::new(directory).join(tail)
            });
        }
    }
    Ok(PathBuf::from(value))
}

/// Python Path.resolve(strict=False): resolve symlinks before `..`, preserving missing tails.
/// std::fs::canonicalize alone rejects non-existing trailing components.
pub fn resolve_path(path: &Path) -> Result<PathBuf> {
    if !path.is_absolute() {
        return Err(invalid("path to resolve must be absolute"));
    }
    enum Pending {
        Part(std::ffi::OsString),
        EndLink(PathBuf),
    }
    let mut pending: VecDeque<_> = path
        .components()
        .map(|c| Pending::Part(c.as_os_str().to_owned()))
        .collect();
    let mut resolved = PathBuf::from("/");
    let mut active_links = BTreeSet::new();
    while let Some(item) = pending.pop_front() {
        let part = match item {
            Pending::Part(part) => part,
            Pending::EndLink(link) => {
                active_links.remove(&link);
                continue;
            }
        };
        match Path::new(&part).components().next() {
            Some(Component::RootDir | Component::CurDir) => continue,
            Some(Component::ParentDir) => {
                resolved.pop();
                continue;
            }
            _ => {}
        }
        let candidate = resolved.join(&part);
        match fs::symlink_metadata(&candidate) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                if !active_links.insert(candidate.clone()) {
                    return Err(invalid("symlink loop while resolving path"));
                }
                let target = fs::read_link(&candidate)?;
                pending.push_front(Pending::EndLink(candidate));
                if target.is_absolute() {
                    resolved = PathBuf::from("/");
                }
                for component in target.components().rev() {
                    pending.push_front(Pending::Part(component.as_os_str().to_owned()));
                }
            }
            Ok(_) => resolved.push(part),
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                ) =>
            {
                resolved.push(part)
            }
            Err(e) => return Err(e.into()),
        }
    }
    Ok(resolved)
}

/// Bind requests to the configured producer and canonical catalog path.
/// Replacing a directory's contents does not change this logical identity.
pub fn source_id(root: &Path, host: &HostIdentity) -> Result<String> {
    let root = resolve_path(root)?;
    let stat = fs::metadata(&root)?;
    if !stat.is_dir() {
        return Err(invalid("catalog source must be a directory"));
    }
    let preimage = serde_json::to_string(&[path_text(&root)?, host.as_str()])
        .expect("string pair serialization");
    Ok(format!("{:x}", Sha256::digest(preimage.as_bytes())))
}
