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

/// Fixed hc terminal label identifying the enrolled Session running in a terminal.
pub const SESSION_LABEL: &str = "streams.session";

/// Fixed hc terminal label identifying the Stream associated with a terminal.
pub const STREAM_LABEL: &str = "streams.stream";

/// Emit a save notice on the caller's hc terminal (`HC_TERMINAL_ID`) so reactive views refresh.
/// Outside an hc terminal, does nothing and returns `Ok(())`.
pub fn notify_saved(
    environment: &BTreeMap<String, String>,
    cwd: &Path,
    timeout_seconds: f64,
) -> Result<()> {
    let token = uuid::Uuid::new_v4().to_string();
    let pair = format!("{SAVE_NOTICE_LABEL}={token}");
    write_terminal_labels(environment, cwd, &[pair], timeout_seconds)
}

/// Label the caller's hc terminal (`HC_TERMINAL_ID`) with its canonical Session and Stream keys
/// right before `exec`ing a resumed harness, so desktop views recognize the launching terminal
/// before the harness finishes booting. Outside an hc terminal, does nothing and returns `Ok(())`.
pub fn label_session_terminal(
    environment: &BTreeMap<String, String>,
    cwd: &Path,
    session_key: &str,
    stream_key: &str,
    timeout_seconds: f64,
) -> Result<()> {
    let pairs = [
        format!("{SESSION_LABEL}={session_key}"),
        format!("{STREAM_LABEL}={stream_key}"),
    ];
    write_terminal_labels(environment, cwd, &pairs, timeout_seconds)
}

fn write_terminal_labels(
    environment: &BTreeMap<String, String>,
    cwd: &Path,
    pairs: &[String],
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
    let env: BTreeMap<OsString, OsString> = environment
        .iter()
        .map(|(k, v)| (OsString::from(k), OsString::from(v)))
        .collect();
    let mut args = Vec::with_capacity(2 + pairs.len());
    args.push(OsString::from("label"));
    args.push(OsString::from(terminal));
    for pair in pairs {
        args.push(OsString::from(pair));
    }
    let request = ProcessRequest {
        program,
        args,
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
