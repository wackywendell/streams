//! Save notice on the caller's hc terminal, using the fixed `streams.saved` label.

use std::{
    collections::BTreeMap,
    ffi::OsString,
    path::{Path, PathBuf},
};

use crate::{
    frontend::FrontendError,
    process::{NativeProcessRunner, ProcessRequest, ProcessRunner},
    runtime::Result,
};

/// Fixed hc terminal label written with a fresh token after any catalog save.
pub const SAVE_NOTICE_LABEL: &str = "streams.saved";

/// Emit a save notice on the caller's hc terminal (`HC_TERMINAL_ID`) so reactive views refresh.
/// Outside an hc terminal, does nothing and returns `Ok(())`.
pub fn notify_saved(
    environment: &BTreeMap<String, String>,
    cwd: &Path,
    timeout_seconds: f64,
) -> Result<()> {
    let Some(terminal) = environment
        .get("HC_TERMINAL_ID")
        .filter(|value| !value.is_empty())
    else {
        return Ok(());
    };
    if terminal.contains('/') || crate::model::check_text(terminal, "terminal", false).is_err() {
        return Err(FrontendError::invalid("invalid hc terminal identifier").into());
    }
    let program = environment
        .get("HC_BIN_PATH")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("hc"));
    let token = uuid::Uuid::new_v4().to_string();
    let label_arg = format!("{SAVE_NOTICE_LABEL}={token}");
    let env: BTreeMap<OsString, OsString> = environment
        .iter()
        .map(|(k, v)| (OsString::from(k), OsString::from(v)))
        .collect();
    let request = ProcessRequest {
        program,
        args: vec![
            OsString::from("label"),
            OsString::from(terminal),
            OsString::from(label_arg),
        ],
        cwd: Some(cwd.to_path_buf()),
        input: None,
        env,
        allowed: vec![0],
        timeout: timeout_seconds,
    };
    NativeProcessRunner
        .run(&request)
        .map_err(|error| FrontendError::invalid(error.message))?;
    Ok(())
}
