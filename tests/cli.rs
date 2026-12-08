//! End-to-end CLI-by-entity contract tests covering all 6 CUJs, selectors, edits,
//! documents, artifacts, config, catalog, and exit codes (0, 1, 2, 3).

use std::{
    fs,
    io::Write,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

use serde_json::{Value, json};

struct Fixture {
    directory: tempfile::TempDir,
}

impl Fixture {
    fn new() -> Self {
        let fixture = Self {
            directory: tempfile::tempdir().unwrap(),
        };
        fixture.ok_json(&["catalog", "init", "--sync", "none"], None);
        fixture.ok_json(&["config", "set", "frontend.mode", "none"], None);
        fixture
    }

    fn home(&self) -> &Path {
        self.directory.path()
    }

    fn root(&self) -> PathBuf {
        self.home().join("data/streams/catalog")
    }

    fn command(&self) -> Command {
        let home = self.home();
        let mut command = Command::new(env!("CARGO_BIN_EXE_streams"));
        command
            .env_clear()
            .env("HOME", home)
            .env("XDG_CONFIG_HOME", home.join("config"))
            .env("XDG_DATA_HOME", home.join("data"))
            .env("XDG_STATE_HOME", home.join("state"))
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_SYSTEM", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .current_dir(home);
        command
    }

    fn run_raw(&self, argv: &[&str], input: Option<&str>) -> (i32, Vec<u8>, String) {
        self.run_with(self.command(), argv, input)
    }

    fn run_with(
        &self,
        mut command: Command,
        argv: &[&str],
        input: Option<&str>,
    ) -> (i32, Vec<u8>, String) {
        command.args(argv);
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        if let Some(text) = input {
            child
                .stdin
                .take()
                .unwrap()
                .write_all(text.as_bytes())
                .unwrap();
        }
        let output = child.wait_with_output().unwrap();
        (
            output.status.code().unwrap(),
            output.stdout,
            String::from_utf8_lossy(&output.stderr).into_owned(),
        )
    }

    fn run_json(&self, argv: &[&str], input: Option<&str>) -> (i32, Value, String) {
        let mut full: Vec<&str> = argv.to_vec();
        if !full.contains(&"--json") {
            full.push("--json");
        }
        let (code, stdout, stderr) = self.run_raw(&full, input);
        let value = serde_json::from_slice(&stdout).unwrap_or_else(|e| {
            panic!(
                "{full:?} (exit {code}) invalid JSON: {e}\nstdout={}\nstderr={stderr}",
                String::from_utf8_lossy(&stdout)
            )
        });
        (code, value, stderr)
    }

    fn ok_json(&self, argv: &[&str], input: Option<&str>) -> Value {
        let (code, value, stderr) = self.run_json(argv, input);
        assert_eq!(code, 0, "{argv:?} failed: {value} stderr={stderr}");
        value
    }
}

#[test]
fn removed_commands_fail_with_parser_usage_exit_code_2() {
    let f = Fixture::new();
    for old in [
        &["open"][..],
        &["start", "Work"][..],
        &["agent", "context"][..],
        &["integration", "describe"][..],
        &["native", "pane"][..],
        &["serve"][..],
        &["reference", "list"][..],
        &["checkout", "list"][..],
        &["frontend", "get"][..],
    ] {
        let (code, _, _) = f.run_raw(old, None);
        assert_eq!(code, 2, "old command {old:?} should exit 2");
    }
}

#[test]
fn cuj1_list_filter_prefix_select_and_session_resume_runs_harness_in_directory() {
    let f = Fixture::new();
    let workdir = f.home().join("work-repo");
    fs::create_dir_all(&workdir).unwrap();

    // Fake `pi` executable on PATH that records cwd, argv, and env (verifying no STREAMS_* env set).
    let bin_dir = f.home().join("fake-bin");
    fs::create_dir_all(&bin_dir).unwrap();
    let log_file = f.home().join("pi-invocation.txt");
    let fake_pi = bin_dir.join("pi");
    fs::write(
        &fake_pi,
        format!(
            "#!/bin/sh\npwd > \"{}\"\nprintf '%s\\n' \"$@\" >> \"{}\"\nprintf 'ENV_STREAMS=%s\\n' \"${{STREAMS_SESSION:-}}\" \"${{STREAMS_STREAM_ID:-}}\" >> \"{}\"\n",
            log_file.display(),
            log_file.display(),
            log_file.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&fake_pi, fs::Permissions::from_mode(0o755)).unwrap();

    let s1 = f.ok_json(&["stream", "create", "--title", "First Effort"], None);
    let s1_key = s1["key"].as_str().unwrap();
    let s1_id = s1_key.split('/').nth(1).unwrap();
    let s1_prefix = &s1_id[..8];

    let created = f.ok_json(
        &[
            "session",
            "create",
            "pi/01a1beef",
            "--stream",
            s1_prefix,
            "--title",
            "Build CLI",
            "--directory",
            workdir.to_str().unwrap(),
        ],
        None,
    );
    assert!(created["key"].as_str().unwrap().ends_with("/pi/01a1beef"));

    // Root `list` alias matches `stream list`.
    let listed = f.ok_json(&["list"], None);
    assert_eq!(listed["items"].as_array().unwrap().len(), 1);
    assert_eq!(listed["items"][0]["key"], s1_key);
    assert_eq!(listed["items"][0]["status"], "active");
    assert_eq!(listed["more"], false);

    // `session list --stream PREFIX` lists member Sessions.
    let sessions = f.ok_json(&["session", "list", "--stream", s1_prefix], None);
    assert_eq!(sessions["items"].as_array().unwrap().len(), 1);
    assert_eq!(sessions["items"][0]["key"], created["key"]);

    // `resume` rejects `--json` with exit 2 before running anything.
    let (code, _, _) = f.run_raw(&["resume", "01a1", "--json"], None);
    assert_eq!(code, 2);

    // Root `resume` runs `pi --session 01a1beef` in `directory.path` without setting env vars.
    let mut cmd = f.command();
    let path_env = format!(
        "{}:{}",
        bin_dir.display(),
        std::env::var("PATH").unwrap_or_default()
    );
    cmd.env("PATH", path_env);
    let (code, _, stderr) = f.run_with(cmd, &["resume", "01a1"], None);
    assert_eq!(code, 0, "stderr={stderr}");
    let logged = fs::read_to_string(&log_file).unwrap();
    let lines: Vec<&str> = logged.lines().collect();
    assert_eq!(
        Path::new(lines[0]).canonicalize().unwrap(),
        workdir.canonicalize().unwrap()
    );
    assert_eq!(lines[1], "--session");
    assert_eq!(lines[2], "01a1beef");
    assert_eq!(lines[3], "ENV_STREAMS=");
}

#[test]
fn session_resume_labels_hc_terminal_before_exec_and_tolerates_hc_failure() {
    let f = Fixture::new();
    let workdir = f.home().join("work-repo");
    fs::create_dir_all(&workdir).unwrap();

    let bin_dir = f.home().join("fake-bin");
    fs::create_dir_all(&bin_dir).unwrap();
    let hc_log = f.home().join("hc-label.txt");
    let fake_hc = bin_dir.join("hc");
    fs::write(
        &fake_hc,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"{}\"\n",
            hc_log.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&fake_hc, fs::Permissions::from_mode(0o755)).unwrap();

    let agy_log = f.home().join("agy-invocation.txt");
    let fake_agy = bin_dir.join("agy");
    fs::write(
        &fake_agy,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"{}\"\n",
            agy_log.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&fake_agy, fs::Permissions::from_mode(0o755)).unwrap();

    let stream = f.ok_json(
        &["stream", "create", "--title", "Meeting Transcripts"],
        None,
    );
    let stream_key = stream["key"].as_str().unwrap();
    let session = f.ok_json(
        &[
            "session",
            "create",
            "agy/3d469f23",
            "--stream",
            stream_key,
            "--title",
            "transcribed Zoom script",
            "--directory",
            workdir.to_str().unwrap(),
        ],
        None,
    );
    let session_key = session["key"].as_str().unwrap();

    let path_env = format!(
        "{}:{}",
        bin_dir.display(),
        std::env::var("PATH").unwrap_or_default()
    );
    let mut cmd = f.command();
    cmd.env("PATH", &path_env)
        .env("HC_TERMINAL_ID", "t1xw")
        .env("HC_BIN_PATH", &fake_hc);
    let (code, _, stderr) = f.run_with(cmd, &["session", "resume", session_key], None);
    assert_eq!(code, 0, "stderr={stderr}");

    let hc_lines: Vec<String> = fs::read_to_string(&hc_log)
        .unwrap()
        .lines()
        .map(str::to_owned)
        .collect();
    assert_eq!(
        hc_lines,
        vec![
            "label".to_owned(),
            "t1xw".to_owned(),
            format!("streams.session={session_key}"),
            format!("streams.stream={stream_key}"),
        ]
    );
    let agy_lines: Vec<String> = fs::read_to_string(&agy_log)
        .unwrap()
        .lines()
        .map(str::to_owned)
        .collect();
    assert_eq!(
        agy_lines,
        vec!["--resume".to_owned(), "3d469f23".to_owned()]
    );

    // Best-effort: a failing hc binary must not block resuming the harness.
    let failing_hc = bin_dir.join("hc-fail");
    fs::write(&failing_hc, "#!/bin/sh\nexit 1\n").unwrap();
    fs::set_permissions(&failing_hc, fs::Permissions::from_mode(0o755)).unwrap();
    fs::remove_file(&agy_log).unwrap();
    let mut cmd2 = f.command();
    cmd2.env("PATH", &path_env)
        .env("HC_TERMINAL_ID", "t1xw")
        .env("HC_BIN_PATH", &failing_hc);
    let (code2, _, stderr2) = f.run_with(cmd2, &["session", "resume", session_key], None);
    assert_eq!(code2, 0, "stderr={stderr2}");
    assert!(agy_log.exists());
}

#[test]
fn cuj2_stream_edit_by_prefix_saves_both_fields_and_ambiguity_lists_candidates() {
    let f = Fixture::new();
    let s1 = f.ok_json(&["stream", "create", "--title", "Initial"], None);
    let s1_key = s1["key"].as_str().unwrap();
    let s1_id = s1_key.split('/').nth(1).unwrap();
    let prefix = &s1_id[..8];

    // Edit both title and goal by prefix in one save.
    let edited = f.ok_json(
        &[
            "stream",
            "edit",
            prefix,
            "--title",
            "CLI by entity",
            "--goal",
            "Ship the CLI redesign",
        ],
        None,
    );
    assert_eq!(edited["key"], s1_key);
    assert_eq!(edited["not_written"], json!({}));

    let shown = f.ok_json(&["stream", "show", s1_key], None);
    assert_eq!(
        shown["title"],
        json!({"text": "CLI by entity", "manual": true})
    );
    assert_eq!(
        shown["goal"],
        json!({"text": "Ship the CLI redesign", "short": null, "manual": true})
    );
    assert_eq!(shown["revision"], 2);

    // `--goal-mode` beside `--clear-goal` is a parser usage error (exit 2).
    let (code, _, _) = f.run_raw(
        &[
            "stream",
            "edit",
            s1_key,
            "--clear-goal",
            "--goal-mode",
            "automatic",
        ],
        None,
    );
    assert_eq!(code, 2);

    // Clear goal, then `--goal-mode` alone on null goal fails edit (exit 1).
    f.ok_json(&["stream", "edit", s1_key, "--clear-goal"], None);
    let (code, err, _) = f.run_json(&["stream", "edit", s1_key, "--goal-mode", "manual"], None);
    assert_eq!(code, 1);
    assert_eq!(err["error"]["kind"], "error");

    // Ambiguous prefix lists all matching full keys with `kind: "ambiguous"`.
    // Create two Sessions with a shared prefix `abc-` to test deterministically.
    f.ok_json(
        &[
            "session",
            "create",
            "pi/abc-one",
            "--stream",
            s1_key,
            "--title",
            "One",
        ],
        None,
    );
    f.ok_json(
        &[
            "session",
            "create",
            "pi/abc-two",
            "--stream",
            s1_key,
            "--title",
            "Two",
        ],
        None,
    );
    let (code, err, _) = f.run_json(&["session", "show", "abc-"], None);
    assert_eq!(code, 1);
    assert_eq!(err["error"]["kind"], "ambiguous");
    assert_eq!(err["error"]["candidates"].as_array().unwrap().len(), 2);
}

#[test]
fn cuj3_and_cuj6_agent_report_partial_exit_3_fields_and_not_found() {
    let f = Fixture::new();
    let s = f.ok_json(&["stream", "create", "--title", "Work"], None);
    let s_key = s["key"].as_str().unwrap();
    let sess = f.ok_json(
        &[
            "session",
            "create",
            "claude/conv-1",
            "--stream",
            s_key,
            "--title",
            "Auto Title",
            "--title-mode",
            "automatic",
        ],
        None,
    );
    let sess_key = sess["key"].as_str().unwrap();

    // CUJ 6: `--fields` returns only `key` + requested fields.
    let partial = f.ok_json(
        &["session", "show", sess_key, "--fields", "title,status"],
        None,
    );
    assert_eq!(
        partial,
        json!({
            "key": sess_key,
            "title": { "text": "Auto Title", "manual": false },
            "status": "active"
        })
    );

    // Unknown key gives structured `not-found` and exit 1.
    let (code, err, _) = f.run_json(&["session", "show", "claude/missing"], None);
    assert_eq!(code, 1);
    assert_eq!(err["error"]["kind"], "not-found");

    // Unknown `--fields` name fails listing valid field names.
    let (code, err, _) = f.run_json(&["session", "show", sess_key, "--fields", "bogus"], None);
    assert_eq!(code, 1);
    assert!(err["error"]["message"].as_str().unwrap().contains("title"));

    // CUJ 3: agent reads with `claude/conv-1`, human edits title concurrently, agent saves with `before` -> exit 3!
    let before = f.ok_json(&["session", "show", "claude/conv-1"], None);
    f.ok_json(
        &["session", "edit", sess_key, "--title", "Human Title"],
        None,
    );
    let report = json!({
        "changes": {
            "title": { "text": "Model Title" },
            "next": { "text": "Done implementing", "short": "done" }
        },
        "before": {
            "title": before["title"],
            "next": before["next"]
        }
    })
    .to_string();
    let (code, result, _) = f.run_json(
        &["session", "edit", sess_key, "--input", "-"],
        Some(&report),
    );
    assert_eq!(code, 3, "partial edit must exit 3: {result}");
    assert_eq!(
        result["not_written"]["title"],
        json!({ "text": "Human Title", "manual": true })
    );
    assert!(result["not_written"].get("next").is_none());

    // Replaying exact same request gives same result and exits 3 without bumping revision.
    let rev_before = f.ok_json(&["session", "show", sess_key], None)["revision"].clone();
    let (code2, result2, _) = f.run_json(
        &["session", "edit", sess_key, "--input", "-"],
        Some(&report),
    );
    assert_eq!(code2, 3);
    assert_eq!(result2, result);
    assert_eq!(
        f.ok_json(&["session", "show", sess_key], None)["revision"],
        rev_before
    );
}

#[test]
fn cuj4_and_cuj5_session_list_keys_references_documents_and_artifacts() {
    let f = Fixture::new();
    let workdir = f.home().join("repo");
    fs::create_dir_all(workdir.join("docs")).unwrap();
    fs::write(workdir.join("docs/plan.md"), b"# The Plan\n").unwrap();

    let s = f.ok_json(&["stream", "create", "--title", "Effort"], None);
    let s_key = s["key"].as_str().unwrap();
    let sess = f.ok_json(
        &[
            "session",
            "create",
            "pi/01a10000",
            "--stream",
            s_key,
            "--title",
            "Main",
            "--directory",
            workdir.to_str().unwrap(),
        ],
        None,
    );
    let sess_key = sess["key"].as_str().unwrap();

    // CUJ 5: add document & PR references via flags, read raw bytes via `session document read`.
    f.ok_json(
        &[
            "session",
            "edit",
            "01a1",
            "--add-document",
            "docs/plan.md",
            "--name",
            "Plan",
            "--purpose",
            "The plan",
            "--role",
            "brief",
        ],
        None,
    );
    let shown = f.ok_json(&["session", "show", sess_key], None);
    assert_eq!(shown["references"]["docs/plan.md"]["manual"], true);
    assert_eq!(
        Path::new(
            shown["document_files"]["docs/plan.md"]["path"]
                .as_str()
                .unwrap()
        )
        .canonicalize()
        .unwrap(),
        workdir.join("docs/plan.md").canonicalize().unwrap()
    );

    // `session document read` rejects `--json` (exit 2) and prints exact raw bytes without it.
    let (code, _, _) = f.run_raw(
        &[
            "session",
            "document",
            "read",
            "01a1",
            "docs/plan.md",
            "--json",
        ],
        None,
    );
    assert_eq!(code, 2);
    let (code, bytes, _) = f.run_raw(
        &["session", "document", "read", "01a1", "docs/plan.md"],
        None,
    );
    assert_eq!(code, 0);
    assert_eq!(bytes, b"# The Plan\n");

    // Dropping a reference keeps it in the map with status `dropped`.
    f.ok_json(
        &[
            "session",
            "edit",
            sess_key,
            "--drop-reference",
            "docs/plan.md",
        ],
        None,
    );
    let shown2 = f.ok_json(&["session", "show", sess_key], None);
    assert_eq!(shown2["references"]["docs/plan.md"]["status"], "dropped");

    // CUJ 4: `session list --key` omits missing keys without failing.
    let batch = f.ok_json(
        &[
            "session",
            "list",
            "--key",
            sess_key,
            "--key",
            "host/pi/does-not-exist",
            "--all",
        ],
        None,
    );
    assert_eq!(batch["items"].as_array().unwrap().len(), 1);
    assert_eq!(batch["items"][0]["key"], sess_key);

    // Artifact write/list/read/delete using new entity flags.
    let written = f.ok_json(
        &[
            "artifact",
            "write",
            "notes.md",
            "--session",
            "01a1",
            "--description",
            "Notes for work",
        ],
        Some("artifact body"),
    );
    let art_key = written["key"].as_str().unwrap();
    assert!(art_key.ends_with("/pi/01a10000/notes.md"));

    let (code, _, _) = f.run_raw(&["artifact", "read", art_key, "--json"], None);
    assert_eq!(code, 2);
    let (code, bytes, _) = f.run_raw(&["artifact", "read", "notes.md"], None);
    assert_eq!(code, 0);
    assert_eq!(bytes, b"artifact body");

    let by_stream = f.ok_json(&["artifact", "list", "--stream", s_key], None);
    assert_eq!(by_stream["items"].as_array().unwrap().len(), 1);
    assert_eq!(by_stream["items"][0]["key"], art_key);

    // `artifact delete` requires `--confirm` (exit 2 without it).
    let (code, _, _) = f.run_raw(&["artifact", "delete", art_key], None);
    assert_eq!(code, 2);
    f.ok_json(&["artifact", "delete", art_key, "--confirm"], None);
    assert!(
        f.ok_json(&["artifact", "list", "--session", sess_key], None)["items"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}

#[test]
fn session_create_refuses_bare_id_prefix_or_full_key() {
    let f = Fixture::new();
    let s = f.ok_json(&["stream", "create", "--title", "Effort"], None);
    let s_key = s["key"].as_str().unwrap();
    for bad in ["bare-id", "host/pi/id", "pi/", "/id", "pi/bad..id/extra"] {
        let (code, err, _) = f.run_json(
            &["session", "create", bad, "--stream", s_key, "--title", "T"],
            None,
        );
        assert_eq!(code, 1, "{bad}");
        assert_eq!(err["error"]["kind"], "invalid-ref", "{bad}: {err}");
    }
}

#[test]
fn list_text_rejects_collection_fields_and_limit_reports_more() {
    let f = Fixture::new();
    f.ok_json(&["stream", "create", "--title", "One"], None);
    f.ok_json(&["stream", "create", "--title", "Two"], None);

    let (code, _, stderr) = f.run_raw(&["stream", "list", "--fields", "sessions"], None);
    assert_eq!(code, 1);
    assert!(stderr.contains("--json"), "{stderr}");

    let limited = f.ok_json(&["stream", "list", "--limit", "1"], None);
    assert_eq!(limited["items"].as_array().unwrap().len(), 1);
    assert_eq!(limited["more"], true);

    let (code, stdout, _) = f.run_raw(&["stream", "list", "--limit", "1"], None);
    assert_eq!(code, 0);
    let text = String::from_utf8(stdout).unwrap();
    assert!(text.contains("1 more; raise --limit"), "{text}");

    // `catalog check` and `catalog tidy` work on format 5.
    let check = f.ok_json(&["catalog", "check"], None);
    assert_eq!(check["valid"], true);
    assert_eq!(check["streams"], 2);
    let tidy = f.ok_json(&["catalog", "tidy"], None);
    assert_eq!(tidy["closed_sessions"], 0);

    // `config get` / `config path`.
    let (code, stdout, _) = f.run_raw(&["config", "get", "frontend.mode"], None);
    assert_eq!(code, 0);
    assert_eq!(String::from_utf8(stdout).unwrap().trim(), "none");
    assert!(f.root().join(".catalog-local/records.json").is_file());
}

#[test]
fn top_level_help_hides_card_and_debug_while_subcommands_remain_callable() {
    let f = Fixture::new();
    let (code, stdout, _) = f.run_raw(&["--help"], None);
    assert_eq!(code, 0);
    let help = String::from_utf8(stdout).unwrap();
    for visible in [
        "list", "resume", "stream", "session", "artifact", "config", "catalog", "setup",
    ] {
        assert!(help.contains(visible), "expected {visible} in:\n{help}");
    }
    assert!(!help.contains("  card "), "card should be hidden:\n{help}");
    assert!(
        !help.contains("  debug "),
        "debug should be hidden:\n{help}"
    );

    for hidden in ["card", "debug"] {
        let (code, stdout, _) = f.run_raw(&[hidden, "--help"], None);
        assert_eq!(code, 0, "{hidden} --help should work");
        assert!(String::from_utf8(stdout).unwrap().contains("Usage:"));
    }
}

#[test]
fn stream_delete_only_removes_empty_local_streams() {
    let f = Fixture::new();
    let s1 = f.ok_json(&["stream", "create", "--title", "Primary"], None);
    let s1_key = s1["key"].as_str().unwrap();
    let s2 = f.ok_json(&["stream", "create", "--title", "Temporary"], None);
    let s2_key = s2["key"].as_str().unwrap();

    let sess = f.ok_json(
        &[
            "session",
            "create",
            "pi/01b10000",
            "--stream",
            s2_key,
            "--title",
            "Lane",
        ],
        None,
    );
    let sess_key = sess["key"].as_str().unwrap();

    // Non-empty Stream cannot be deleted.
    let (code, err, _) = f.run_json(&["stream", "delete", s2_key], None);
    assert_eq!(code, 1);
    assert!(
        err["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("still has 1 Session"),
        "expected non-empty error, got: {err}"
    );

    // Move Session to Primary, then delete the now-empty Temporary Stream.
    f.ok_json(&["session", "edit", sess_key, "--stream", s1_key], None);
    let deleted = f.ok_json(&["stream", "delete", s2_key], None);
    assert_eq!(deleted["key"], s2_key);
    assert_eq!(deleted["deleted"], true);

    // Listing and catalog check reflect the deletion cleanly.
    let listed = f.ok_json(&["stream", "list", "--all"], None);
    let keys: Vec<&str> = listed["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["key"].as_str().unwrap())
        .collect();
    assert_eq!(keys, vec![s1_key]);

    let check = f.ok_json(&["catalog", "check"], None);
    assert_eq!(check["valid"], true);
    assert_eq!(check["streams"], 1);
    assert_eq!(check["sessions"], 1);
}

fn git_init_bare(path: &Path) {
    assert!(
        Command::new("git")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_SYSTEM", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .args(["init", "--quiet", "--bare"])
            .arg(path)
            .status()
            .unwrap()
            .success()
    );
}

#[test]
fn git_sync_cli_local_only_and_if_configured_guards() {
    let make_host = || Fixture {
        directory: tempfile::tempdir().unwrap(),
    };

    // 1. Local-only `--sync git` without `--remote` commits locally.
    let local_only = make_host();
    local_only.ok_json(&["config", "set", "frontend.mode", "none"], None);
    local_only.ok_json(&["config", "set", "sync.auto_interval_minutes", "0"], None);
    let init_local = local_only.ok_json(&["catalog", "init", "--sync", "git"], None);
    assert_eq!(init_local["sync"], "git");
    local_only.ok_json(&["stream", "create", "--title", "Local Git"], None);
    let local_sync = local_only.ok_json(&["catalog", "sync"], None);
    assert_eq!(local_sync["local"], "committed");
    assert_eq!(local_sync["sharing"], "local-only");

    // 2. `--if-configured` is a clean no-op when uninitialized or `--sync none` (without scanning),
    //    and invalid `--timeout` exits with usage code 2.
    let uninit = make_host();
    let noop = uninit.ok_json(&["catalog", "sync", "--if-configured"], None);
    assert_eq!(noop["local"], "unchanged");
    assert_eq!(noop["sharing"], "local-only");
    let (code, _, timeout_err) = uninit.run_raw(&["catalog", "sync", "--timeout", "0"], None);
    assert_eq!(code, 2);
    assert!(timeout_err.contains("--timeout"), "{timeout_err}");

    uninit.ok_json(&["catalog", "init", "--sync", "none"], None);
    let corrupt = uninit.root().join("hosts/corrupt/streams/bad.json");
    fs::create_dir_all(corrupt.parent().unwrap()).unwrap();
    fs::write(&corrupt, b"not json").unwrap();
    let none_noop = uninit.ok_json(&["catalog", "sync", "--if-configured"], None);
    assert_eq!(none_noop["sharing"], "local-only");
    // Explicit `catalog sync` on `none` still validates the catalog.
    let (code, none_explicit, _) = uninit.run_json(&["catalog", "sync"], None);
    assert_eq!(code, 3);
    assert_eq!(none_explicit["local"], "repair-required");
}

#[test]
fn git_sync_cli_configure_cross_host_replica_and_failure_surfacing() {
    let shared = tempfile::tempdir().unwrap();
    let remote = shared.path().join("remote.git");
    fs::create_dir_all(&remote).unwrap();
    git_init_bare(&remote);
    let remote_str = remote.to_str().unwrap();

    let make_host = || Fixture {
        directory: tempfile::tempdir().unwrap(),
    };

    // 1. Host A initializes with `--sync none`, creates records + artifact, then transitions via
    //    `catalog configure --sync git --remote ...` and syncs to the bare remote.
    let host_a = make_host();
    host_a.ok_json(&["config", "set", "frontend.mode", "none"], None);
    host_a.ok_json(&["config", "set", "sync.auto_interval_minutes", "0"], None);
    host_a.ok_json(&["catalog", "init", "--sync", "none"], None);
    let s_a = host_a.ok_json(&["stream", "create", "--title", "Alpha Effort"], None);
    let s_a_key = s_a["key"].as_str().unwrap();
    let sess_a = host_a.ok_json(
        &[
            "session",
            "create",
            "pi/01aa0001",
            "--stream",
            s_a_key,
            "--title",
            "Alpha Lane",
        ],
        None,
    );
    let sess_a_key = sess_a["key"].as_str().unwrap();
    let art_a = host_a.ok_json(
        &[
            "artifact",
            "write",
            "report.md",
            "--session",
            sess_a_key,
            "--description",
            "Initial report",
        ],
        Some("synced artifact body"),
    );
    let art_a_key = art_a["key"].as_str().unwrap();

    let configured = host_a.ok_json(
        &[
            "catalog",
            "configure",
            "--sync",
            "git",
            "--remote",
            remote_str,
        ],
        None,
    );
    assert_eq!(configured["sync"], "git");
    assert_eq!(configured["remote"], remote_str);
    assert_eq!(configured["branch"], "main");

    // `git -> none` is refused as not implemented.
    let (code, err, _) = host_a.run_json(&["catalog", "configure", "--sync", "none"], None);
    assert_eq!(code, 1);
    assert!(
        err["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("not implemented"),
        "{err}"
    );

    let sync_a = host_a.ok_json(&["catalog", "sync"], None);
    assert_eq!(sync_a["sharing"], "confirmed");
    let check_a = host_a.ok_json(&["catalog", "check"], None);
    assert_eq!(check_a["valid"], true);
    assert_eq!(check_a["sync"]["strategy"], "git");
    assert_eq!(check_a["sync"]["remote"], remote_str);
    assert_eq!(check_a["sync"]["effective_remote"], remote_str);
    assert_eq!(check_a["last_sync"]["needs_attention"], false);
    assert_eq!(check_a["last_sync"]["sharing"], "confirmed");

    // 2. Host B initializes directly with `--sync git --remote ...`, syncs, and observes Host A's
    //    Stream, Session, and artifact read-only.
    let host_b = make_host();
    host_b.ok_json(&["config", "set", "frontend.mode", "none"], None);
    host_b.ok_json(&["config", "set", "sync.auto_interval_minutes", "0"], None);
    host_b.ok_json(
        &["catalog", "init", "--sync", "git", "--remote", remote_str],
        None,
    );
    let sync_b = host_b.ok_json(&["catalog", "sync"], None);
    assert_eq!(sync_b["sharing"], "confirmed");
    assert_eq!(sync_b["local"], "committed");

    let listed_b = host_b.ok_json(&["stream", "list", "--all"], None);
    let keys_b: Vec<&str> = listed_b["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["key"].as_str().unwrap())
        .collect();
    assert_eq!(keys_b, vec![s_a_key]);

    let (code, art_bytes, _) = host_b.run_raw(&["artifact", "read", art_a_key], None);
    assert_eq!(code, 0);
    assert_eq!(art_bytes, b"synced artifact body");

    // Foreign writes remain refused.
    let (code, _, _) = host_b.run_json(&["stream", "edit", s_a_key, "--title", "Stolen"], None);
    assert_eq!(code, 1);

    // 3. Failure logging + surfacing via `catalog check` and next write stderr warning.
    let broken_remote = shared.path().join("does-not-exist.git");
    host_a.ok_json(
        &[
            "catalog",
            "configure",
            "--sync",
            "git",
            "--remote",
            broken_remote.to_str().unwrap(),
        ],
        None,
    );
    let (code, sync_fail, _) = host_a.run_json(&["catalog", "sync"], None);
    assert_eq!(code, 3);
    assert_eq!(sync_fail["sharing"], "failed");

    let (code, check_fail, check_stderr) = host_a.run_json(&["catalog", "check"], None);
    assert_eq!(code, 3);
    assert_eq!(check_fail["valid"], true);
    assert_eq!(check_fail["last_sync"]["needs_attention"], true);
    assert!(
        check_stderr.contains("last catalog sync needs attention"),
        "{check_stderr}"
    );

    // With auto_interval_minutes=10 (within cooldown), the next write succeeds and surfaces the warning.
    host_a.ok_json(&["config", "set", "sync.auto_interval_minutes", "10"], None);
    let (code, _, write_stderr) =
        host_a.run_json(&["stream", "create", "--title", "During Outage"], None);
    assert_eq!(code, 0);
    assert!(
        write_stderr.contains("last catalog sync needs attention"),
        "{write_stderr}"
    );
}

#[test]
fn git_sync_cli_background_auto_sync_cooldown_and_host_local_skip() {
    let shared = tempfile::tempdir().unwrap();
    let remote = shared.path().join("remote.git");
    fs::create_dir_all(&remote).unwrap();
    git_init_bare(&remote);
    let remote_str = remote.to_str().unwrap();

    let make_host = || Fixture {
        directory: tempfile::tempdir().unwrap(),
    };

    // 1. Detached background auto-sync on write when due, and cooldown skips immediate second write.
    let host_c = make_host();
    host_c.ok_json(&["config", "set", "frontend.mode", "none"], None);
    let default_interval = host_c.ok_json(&["config", "get", "sync.auto_interval_minutes"], None);
    assert_eq!(default_interval, 10);
    host_c.ok_json(
        &["catalog", "init", "--sync", "git", "--remote", remote_str],
        None,
    );
    let last_sync_path = host_c.root().join(".catalog-local/last-sync.json");
    assert!(!last_sync_path.exists());

    host_c.ok_json(&["stream", "create", "--title", "Auto Synced"], None);

    // Poll briefly for the detached background sync to finish and write last-sync.json.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    let mut first_attempt = None;
    while std::time::Instant::now() < deadline {
        if let Ok(text) = fs::read_to_string(&last_sync_path)
            && let Ok(val) = serde_json::from_str::<Value>(&text)
        {
            first_attempt = Some(val);
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    let first_sync = first_attempt.expect("background auto-sync should write last-sync.json");
    assert_eq!(first_sync["needs_attention"], false);
    assert_eq!(first_sync["sharing"], "confirmed");

    // Verify directly against the bare remote that the branch was pushed.
    let remote_ref = Command::new("git")
        .args(["ls-remote", "--heads", remote_str, "main"])
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_SYSTEM", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .unwrap();
    assert!(remote_ref.status.success());
    assert!(
        String::from_utf8_lossy(&remote_ref.stdout).contains("refs/heads/main"),
        "background auto-sync should push refs/heads/main to bare remote"
    );

    // An immediate second write stays within the 10-minute cooldown and does not re-trigger sync.
    host_c.ok_json(&["stream", "create", "--title", "Within Cooldown"], None);
    std::thread::sleep(std::time::Duration::from_millis(250));
    let second_sync: Value =
        serde_json::from_str(&fs::read_to_string(&last_sync_path).unwrap()).unwrap();
    assert_eq!(
        second_sync["attempted_at_ms"],
        first_sync["attempted_at_ms"]
    );

    // 2. Host-local writes (`config set`, `card mode`) never trigger background catalog sync.
    let host_d = make_host();
    host_d.ok_json(&["config", "set", "frontend.mode", "none"], None);
    host_d.ok_json(
        &["catalog", "init", "--sync", "git", "--remote", remote_str],
        None,
    );
    let host_d_last_sync = host_d.root().join(".catalog-local/last-sync.json");
    assert!(!host_d_last_sync.exists());
    host_d.ok_json(&["config", "set", "pi.reporting.frequency", "2"], None);
    host_d.ok_json(&["card", "mode", "pi/01dd0001", "manual"], None);
    std::thread::sleep(std::time::Duration::from_millis(250));
    assert!(
        !host_d_last_sync.exists(),
        "host-local config/card writes must not trigger catalog sync"
    );
}

#[test]
fn host_label_is_written_at_init_editable_and_shown_across_hosts() {
    let bare = tempfile::tempdir().unwrap();
    git_init_bare(bare.path());
    let remote = bare.path().to_str().unwrap();

    let make_host = || {
        let host = Fixture {
            directory: tempfile::tempdir().unwrap(),
        };
        host.ok_json(&["config", "set", "frontend.mode", "none"], None);
        host.ok_json(&["config", "set", "sync.auto_interval_minutes", "0"], None);
        host
    };

    let host_a = make_host();
    let init_a = host_a.ok_json(
        &[
            "catalog", "init", "--sync", "git", "--remote", remote, "--label", "macbook",
        ],
        None,
    );
    assert_eq!(init_a["host_label"], "macbook");
    let host_a_id = init_a["host_id"].as_str().unwrap().to_owned();
    assert!(
        host_a
            .root()
            .join(format!("hosts/{host_a_id}/host.json"))
            .exists()
    );

    let read_label = host_a.ok_json(&["catalog", "label"], None);
    assert_eq!(read_label["label"], "macbook");
    let updated = host_a.ok_json(&["catalog", "label", "work-mac"], None);
    assert_eq!(updated["label"], "work-mac");
    assert_eq!(updated["written"], true);

    let stream = host_a.ok_json(&["stream", "create", "--title", "Mac stream"], None);
    let stream_key = stream["key"].as_str().unwrap().to_owned();
    let session = host_a.ok_json(
        &[
            "session",
            "create",
            "pi/01ab0001",
            "--stream",
            &stream_key,
            "--title",
            "Mac session",
        ],
        None,
    );
    let session_key = session["key"].as_str().unwrap().to_owned();
    host_a.ok_json(&["catalog", "sync"], None);

    let shown_stream = host_a.ok_json(&["stream", "show", &stream_key], None);
    assert_eq!(shown_stream["host_label"], "work-mac");
    let shown_session = host_a.ok_json(&["session", "show", &session_key], None);
    assert_eq!(shown_session["host_label"], "work-mac");

    let host_b = make_host();
    host_b.ok_json(
        &[
            "catalog",
            "init",
            "--sync",
            "git",
            "--remote",
            remote,
            "--label",
            "retriever",
        ],
        None,
    );
    host_b.ok_json(&["catalog", "sync"], None);
    host_b.ok_json(&["stream", "create", "--title", "Linux stream"], None);

    let listed = host_b.ok_json(&["stream", "list", "--all"], None);
    let items = listed["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    let labels: Vec<&str> = items
        .iter()
        .map(|item| item["host_label"].as_str().unwrap())
        .collect();
    assert!(labels.contains(&"work-mac"), "{labels:?}");
    assert!(labels.contains(&"retriever"), "{labels:?}");

    let listed_sessions = host_b.ok_json(&["session", "list", "--all"], None);
    assert_eq!(listed_sessions["items"][0]["host_label"], "work-mac");
}

#[test]
fn session_next_flags_and_stream_show_summaries_roundtrip() {
    let f = Fixture::new();
    let stream = f.ok_json(&["stream", "create", "--title", "Card Fields"], None);
    let stream_key = stream["key"].as_str().unwrap();
    let session = f.ok_json(
        &[
            "session",
            "create",
            "pi/s-next",
            "--stream",
            stream_key,
            "--title",
            "CLI lane",
        ],
        None,
    );
    let sess_key = session["key"].as_str().unwrap();

    // --next-short without --next or --next-file is a usage error.
    let (code, _, stderr) = f.run_raw(
        &["session", "edit", sess_key, "--next-short", "Only short"],
        None,
    );
    assert_eq!(code, 2, "{stderr}");
    assert!(
        stderr.contains("--next-short requires --next or --next-file"),
        "{stderr}"
    );

    // Set recap and next with short forms.
    f.ok_json(
        &[
            "session",
            "edit",
            sess_key,
            "--recap",
            "Collapsed card fields into recap and next.",
            "--recap-short",
            "Card fields",
            "--next",
            "Run migration on both hosts.",
            "--next-short",
            "Run migration",
        ],
        None,
    );
    let shown = f.ok_json(&["session", "show", sess_key], None);
    assert_eq!(
        shown["recap"]["text"],
        "Collapsed card fields into recap and next."
    );
    assert_eq!(shown["recap"]["short"], "Card fields");
    assert_eq!(shown["next"]["text"], "Run migration on both hosts.");
    assert_eq!(shown["next"]["short"], "Run migration");

    // stream show embeds both recap and next on StreamSessionSummary.
    let shown_stream = f.ok_json(&["stream", "show", stream_key], None);
    assert_eq!(shown_stream["sessions"][0]["recap"]["short"], "Card fields");
    assert_eq!(
        shown_stream["sessions"][0]["next"]["short"],
        "Run migration"
    );

    // --next-file updates next from disk, and --clear-next sets next to null.
    let next_file = f.home().join("next.txt");
    fs::write(&next_file, "Merge branch to main.\n").unwrap();
    f.ok_json(
        &[
            "session",
            "edit",
            sess_key,
            "--next-file",
            next_file.to_str().unwrap(),
            "--next-short",
            "Merge main",
        ],
        None,
    );
    let after_file = f.ok_json(&["session", "show", sess_key], None);
    assert_eq!(after_file["next"]["text"], "Merge branch to main.");
    assert_eq!(after_file["next"]["short"], "Merge main");

    f.ok_json(&["session", "edit", sess_key, "--clear-next"], None);
    let after_clear = f.ok_json(&["session", "show", sess_key], None);
    assert!(after_clear["next"].is_null());
    let stream_after_clear = f.ok_json(&["stream", "show", stream_key], None);
    assert!(stream_after_clear["sessions"][0]["next"].is_null());
    assert_eq!(
        stream_after_clear["sessions"][0]["recap"]["short"],
        "Card fields"
    );
}
