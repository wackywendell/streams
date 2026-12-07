use std::{
    fs,
    os::unix::fs::{MetadataExt, PermissionsExt, symlink},
    path::{Path, PathBuf},
    process::Command,
};

use serde_json::Value;

struct SetupFixture {
    _temp: tempfile::TempDir,
    home: PathBuf,
    bin_dir: PathBuf,
    cwd: PathBuf,
}

impl SetupFixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let bin_dir = temp.path().join("bin");
        let cwd = temp.path().join("cwd");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&bin_dir).unwrap();
        fs::create_dir_all(&cwd).unwrap();
        Self {
            _temp: temp,
            home,
            bin_dir,
            cwd,
        }
    }

    fn write_fake_tool(&self, name: &str, body: &str) -> PathBuf {
        let path = self.bin_dir.join(name);
        fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    fn run_raw(&self, args: &[&str], extra_env: &[(&str, &str)]) -> (i32, String, String) {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_streams"));
        cmd.args(args)
            .current_dir(&self.cwd)
            .env_clear()
            .env("HOME", &self.home)
            .env("PATH", &self.bin_dir);
        for (key, value) in extra_env {
            cmd.env(key, value);
        }
        let output = cmd.output().unwrap();
        (
            output.status.code().unwrap_or(-1),
            String::from_utf8(output.stdout).unwrap(),
            String::from_utf8(output.stderr).unwrap(),
        )
    }

    fn run_json(&self, args: &[&str], extra_env: &[(&str, &str)]) -> (i32, Value, String) {
        let mut full_args = vec!["--json"];
        full_args.extend_from_slice(args);
        let (code, stdout, stderr) = self.run_raw(&full_args, extra_env);
        let value: Value = serde_json::from_str(&stdout)
            .unwrap_or_else(|e| panic!("invalid JSON ({e}): stdout={stdout:?} stderr={stderr:?}"));
        (code, value, stderr)
    }
}

fn component<'a>(report: &'a Value, name: &str) -> &'a Value {
    report["components"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["component"] == name)
        .unwrap_or_else(|| panic!("missing component {name} in {report}"))
}

#[test]
fn cli_version_matches_cargo_package_version() {
    let f = SetupFixture::new();
    let (code, stdout, stderr) = f.run_raw(&["--version"], &[]);
    assert_eq!(code, 0, "stderr={stderr}");
    assert_eq!(
        stdout.trim(),
        format!("streams {}", env!("CARGO_PKG_VERSION"))
    );
}

#[test]
fn setup_auto_detects_components_and_is_idempotent() {
    let f = SetupFixture::new();

    // Fresh machine with neither herdr-app nor agy present: only skill installs.
    let (code, first, stderr) = f.run_json(&["setup"], &[]);
    assert_eq!(code, 0, "stderr={stderr}");
    assert_eq!(first["ok"], true);
    assert_eq!(component(&first, "skill")["status"], "installed");
    assert_eq!(component(&first, "herdr-app")["status"], "skipped");
    assert_eq!(component(&first, "herdr-layout")["status"], "skipped");
    assert_eq!(component(&first, "agy-plugin")["status"], "skipped");

    let skill_dir = f.home.join(".agents/skills/streams");
    assert!(skill_dir.join("SKILL.md").is_file());
    assert!(skill_dir.join("agents/openai.yaml").is_file());
    assert!(skill_dir.join("references/reporting.md").is_file());
    assert!(!f.home.join(".config/herdr-app/mods/streams").exists());
    assert!(!f.home.join(".gemini/config/plugins/streams").exists());

    // Re-running with no changes is a clean no-op.
    let (code, second, _) = f.run_json(&["setup"], &[]);
    assert_eq!(code, 0);
    assert_eq!(component(&second, "skill")["status"], "unchanged");
    assert_eq!(component(&second, "skill")["written"], 0);
    assert_eq!(component(&second, "skill")["removed"], 0);

    // Creating config dirs triggers auto-detection on next run.
    fs::create_dir_all(f.home.join(".config/herdr-app")).unwrap();
    fs::create_dir_all(f.home.join(".gemini/config/plugins")).unwrap();

    let (code, third, _) = f.run_json(&["setup"], &[]);
    assert_eq!(code, 0);
    assert_eq!(component(&third, "skill")["status"], "unchanged");
    assert_eq!(component(&third, "herdr-app")["status"], "installed");
    assert_eq!(component(&third, "herdr-layout")["status"], "skipped");
    assert_eq!(component(&third, "agy-plugin")["status"], "installed");

    // Verify herdr-app assets exclude tests/ and package.json, include icons.
    let herdr_dir = f.home.join(".config/herdr-app/mods/streams");
    assert!(herdr_dir.join("mod.json").is_file());
    assert!(herdr_dir.join("main.js").is_file());
    assert!(herdr_dir.join("icons/circle-dot.svg").is_file());
    assert!(!herdr_dir.join("package.json").exists());
    assert!(!herdr_dir.join("tests").exists());

    // Verify agy-plugin assets include shared reporting-prompts.mjs and +x scripts, exclude tests.
    let agy_dir = f.home.join(".gemini/config/plugins/streams");
    assert!(agy_dir.join("plugin.json").is_file());
    assert!(agy_dir.join("hooks.json").is_file());
    assert!(agy_dir.join("rules/AGENTS.md").is_file());
    assert!(agy_dir.join("skills/report/SKILL.md").is_file());
    assert!(!agy_dir.join("tests").exists());

    let repo_prompts = Path::new(env!("CARGO_MANIFEST_DIR")).join("prompts/reporting.mjs");
    assert_eq!(
        fs::read(agy_dir.join("lib/reporting-prompts.mjs")).unwrap(),
        fs::read(repo_prompts).unwrap()
    );
    for shared in ["streams-cli.mjs", "report-edits.mjs"] {
        let repo_shared = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("shared")
            .join(shared);
        assert_eq!(
            fs::read(agy_dir.join("lib/shared").join(shared)).unwrap(),
            fs::read(repo_shared).unwrap()
        );
    }
    assert!(herdr_dir.join("projections.js").is_file());
    for script in [
        "pre-invocation.mjs",
        "session-start.mjs",
        "stop.mjs",
        "worker.mjs",
    ] {
        let meta = fs::metadata(agy_dir.join("scripts").join(script)).unwrap();
        assert_ne!(meta.mode() & 0o100, 0, "expected {script} to be executable");
    }
}

#[test]
fn setup_flags_allow_enabling_disabling_and_check_mode() {
    let f = SetupFixture::new();

    // --check reports planned installs without writing anything.
    let (code, dry, _) = f.run_json(&["setup", "--all", "--herdr-layout", "--check"], &[]);
    assert_eq!(code, 0);
    assert_eq!(dry["check"], true);
    assert_eq!(component(&dry, "skill")["status"], "would-install");
    assert_eq!(component(&dry, "herdr-app")["status"], "would-install");
    assert_eq!(component(&dry, "herdr-layout")["status"], "would-install");
    assert_eq!(component(&dry, "agy-plugin")["status"], "would-install");
    assert!(!f.home.join(".agents/skills/streams").exists());
    assert!(!f.home.join(".config/herdr-app").exists());
    assert!(!f.home.join(".gemini/config/plugins").exists());

    // --all with --no-agy-plugin installs skill + herdr-app, skips agy-plugin and layout.
    let (code, report, _) = f.run_json(&["setup", "--all", "--no-agy-plugin"], &[]);
    assert_eq!(code, 0);
    assert_eq!(component(&report, "skill")["status"], "installed");
    assert_eq!(component(&report, "herdr-app")["status"], "installed");
    assert_eq!(component(&report, "herdr-layout")["status"], "skipped");
    assert_eq!(component(&report, "agy-plugin")["status"], "skipped");

    // --only herdr-layout installs layout without touching sibling layouts.
    let layouts_dir = f.home.join(".config/herdr-app/layouts");
    fs::create_dir_all(&layouts_dir).unwrap();
    fs::write(layouts_dir.join("custom.json"), r#"{"custom":true}"#).unwrap();

    let (code, layout_report, _) = f.run_json(&["setup", "--only", "herdr-layout"], &[]);
    assert_eq!(code, 0);
    assert_eq!(component(&layout_report, "skill")["status"], "skipped");
    assert_eq!(component(&layout_report, "herdr-app")["status"], "skipped");
    assert_eq!(
        component(&layout_report, "herdr-layout")["status"],
        "installed"
    );
    assert_eq!(component(&layout_report, "agy-plugin")["status"], "skipped");
    assert!(layouts_dir.join("streams.json").is_file());
    assert_eq!(
        fs::read_to_string(layouts_dir.join("custom.json")).unwrap(),
        r#"{"custom":true}"#
    );
}

#[test]
fn setup_updates_drifted_files_fixes_permissions_and_prunes_stale_entries() {
    let f = SetupFixture::new();
    let (code, _, _) = f.run_json(&["setup", "--all"], &[]);
    assert_eq!(code, 0);

    // Drift file contents, strip +x on an agy script, and add stale files + empty dir.
    let herdr_dir = f.home.join(".config/herdr-app/mods/streams");
    fs::write(herdr_dir.join("main.js"), "// drifted\n").unwrap();
    fs::write(herdr_dir.join("obsolete.js"), "// stale\n").unwrap();
    fs::create_dir_all(herdr_dir.join("stale-dir")).unwrap();
    fs::write(herdr_dir.join("stale-dir/old.txt"), "old").unwrap();

    let worker = f
        .home
        .join(".gemini/config/plugins/streams/scripts/worker.mjs");
    fs::set_permissions(&worker, fs::Permissions::from_mode(0o644)).unwrap();

    // --check reports would-update without mutating disk.
    let (code, dry, _) = f.run_json(&["setup", "--all", "--check"], &[]);
    assert_eq!(code, 0);
    assert_eq!(component(&dry, "herdr-app")["status"], "would-update");
    assert_eq!(component(&dry, "herdr-app")["written"], 1);
    assert_eq!(component(&dry, "herdr-app")["removed"], 2);
    assert_eq!(component(&dry, "agy-plugin")["status"], "would-update");
    assert_eq!(component(&dry, "agy-plugin")["written"], 1);
    assert!(herdr_dir.join("obsolete.js").exists());

    // Actual run reconciles everything cleanly.
    let (code, updated, _) = f.run_json(&["setup", "--all"], &[]);
    assert_eq!(code, 0);
    assert_eq!(component(&updated, "herdr-app")["status"], "updated");
    assert_eq!(component(&updated, "herdr-app")["written"], 1);
    assert_eq!(component(&updated, "herdr-app")["removed"], 2);
    assert!(!herdr_dir.join("obsolete.js").exists());
    assert!(!herdr_dir.join("stale-dir").exists());
    assert_eq!(component(&updated, "agy-plugin")["status"], "updated");
    assert_ne!(fs::metadata(&worker).unwrap().mode() & 0o100, 0);
}

#[test]
fn setup_preserves_existing_symlinks_and_honors_env_overrides() {
    let f = SetupFixture::new();
    let custom_skills = f.home.join("custom-skills");
    let custom_herdr = f.home.join("custom-herdr");
    let custom_agy = f.home.join("custom-agy");
    let external = f.home.join("external-checkout");
    fs::create_dir_all(&custom_skills).unwrap();
    fs::create_dir_all(custom_herdr.join("mods")).unwrap();
    fs::create_dir_all(custom_herdr.join("layouts")).unwrap();
    fs::create_dir_all(&custom_agy).unwrap();
    fs::create_dir_all(&external).unwrap();
    fs::write(external.join("sentinel.txt"), "do-not-touch").unwrap();
    let layout_target = external.join("my-layout.json");
    fs::write(&layout_target, r#"{"user":true}"#).unwrap();

    symlink(&external, custom_skills.join("streams")).unwrap();
    symlink(&external, custom_herdr.join("mods/streams")).unwrap();
    symlink(&layout_target, custom_herdr.join("layouts/streams.json")).unwrap();
    symlink(&external, custom_agy.join("streams")).unwrap();

    let env = [
        ("AGENTS_SKILLS_DIR", custom_skills.to_str().unwrap()),
        ("HERDR_APP_HOME", custom_herdr.to_str().unwrap()),
        ("AGY_PLUGINS_DIR", custom_agy.to_str().unwrap()),
    ];
    let (code, report, _) = f.run_json(&["setup", "--all", "--herdr-layout"], &env);
    assert_eq!(code, 0);
    assert_eq!(report["ok"], true);
    for name in ["skill", "herdr-app", "herdr-layout", "agy-plugin"] {
        let item = component(&report, name);
        assert_eq!(item["status"], "skipped", "expected {name} skipped: {item}");
        assert!(
            item["reason"].as_str().unwrap_or("").contains("symlink ->"),
            "expected symlink reason for {name}: {item}"
        );
    }
    // External checkout target was untouched.
    assert_eq!(
        fs::read_to_string(external.join("sentinel.txt")).unwrap(),
        "do-not-touch"
    );
    assert_eq!(
        fs::read_to_string(&layout_target).unwrap(),
        r#"{"user":true}"#
    );
}

#[test]
fn setup_runs_herdr_app_and_agy_validators_when_available() {
    let f = SetupFixture::new();
    let log = f.home.join("validator.log");

    // Passing fake validators on PATH also trigger auto-detection.
    f.write_fake_tool(
        "herdr-app",
        &format!("echo \"herdr-app $*\" >> \"{}\"\nexit 0", log.display()),
    );
    f.write_fake_tool(
        "agy",
        &format!("echo \"agy $*\" >> \"{}\"\nexit 0", log.display()),
    );

    let (code, pass, _) = f.run_json(&["setup"], &[]);
    assert_eq!(code, 0);
    assert_eq!(pass["ok"], true);
    assert_eq!(component(&pass, "herdr-app")["status"], "installed");
    assert_eq!(
        component(&pass, "herdr-app")["validation"]["status"],
        "passed"
    );
    assert_eq!(component(&pass, "agy-plugin")["status"], "installed");
    assert_eq!(
        component(&pass, "agy-plugin")["validation"]["status"],
        "passed"
    );

    let recorded = fs::read_to_string(&log).unwrap();
    assert!(recorded.contains(&format!(
        "herdr-app check {}",
        f.home.join(".config/herdr-app/mods/streams").display()
    )));
    assert!(recorded.contains(&format!(
        "agy plugin validate {}",
        f.home.join(".gemini/config/plugins/streams").display()
    )));

    // Failing validator surfaces detail and returns exit code 1.
    f.write_fake_tool("agy", "echo 'bad hook manifest' >&2\nexit 2");
    let (code, fail, _) = f.run_json(&["setup"], &[]);
    assert_eq!(code, 1);
    assert_eq!(fail["ok"], false);
    assert_eq!(
        component(&fail, "herdr-app")["validation"]["status"],
        "passed"
    );
    assert_eq!(
        component(&fail, "agy-plugin")["validation"]["status"],
        "failed"
    );
    assert!(
        component(&fail, "agy-plugin")["validation"]["detail"]
            .as_str()
            .unwrap()
            .contains("bad hook manifest")
    );
}

#[test]
fn setup_herdr_app_preserves_generated_files_while_still_pruning_stale_mod_files() {
    let f = SetupFixture::new();
    let (code, _, _) = f.run_json(&["setup", "--only", "herdr-app"], &[]);
    assert_eq!(code, 0);

    let herdr_dir = f.home.join(".config/herdr-app/mods/streams");
    // Simulate herdr-app-generated files, hidden files/dirs, nested .d.ts, and node_modules.
    fs::write(herdr_dir.join("gpui-kit.d.ts"), "declare module 'gpui';\n").unwrap();
    fs::write(herdr_dir.join("jsconfig.json"), r#"{"compilerOptions":{}}"#).unwrap();
    fs::write(herdr_dir.join(".DS_Store"), "finder").unwrap();
    fs::create_dir_all(herdr_dir.join(".cache")).unwrap();
    fs::write(herdr_dir.join(".cache/index.json"), "{}").unwrap();
    fs::create_dir_all(herdr_dir.join("node_modules/pkg")).unwrap();
    fs::write(herdr_dir.join("node_modules/pkg/index.js"), "export {};\n").unwrap();
    fs::create_dir_all(herdr_dir.join("types")).unwrap();
    fs::write(herdr_dir.join("types/extra.d.ts"), "export {};\n").unwrap();

    // Both --check and real runs treat the mod as unchanged.
    for args in [
        &["setup", "--only", "herdr-app", "--check"][..],
        &["setup", "--only", "herdr-app"][..],
    ] {
        let (code, report, stderr) = f.run_json(args, &[]);
        assert_eq!(code, 0, "stderr={stderr}");
        let item = component(&report, "herdr-app");
        assert_eq!(item["status"], "unchanged", "report={item}");
        assert_eq!(item["written"], 0);
        assert_eq!(item["removed"], 0);
    }

    // Stale mod files are still pruned without touching the ignored entries.
    fs::write(herdr_dir.join("obsolete.js"), "// stale\n").unwrap();
    let (code, pruned, stderr) = f.run_json(&["setup", "--only", "herdr-app"], &[]);
    assert_eq!(code, 0, "stderr={stderr}");
    assert_eq!(component(&pruned, "herdr-app")["status"], "updated");
    assert_eq!(component(&pruned, "herdr-app")["removed"], 1);
    assert!(!herdr_dir.join("obsolete.js").exists());

    for preserved in [
        "gpui-kit.d.ts",
        "jsconfig.json",
        ".DS_Store",
        ".cache/index.json",
        "node_modules/pkg/index.js",
        "types/extra.d.ts",
    ] {
        assert!(
            herdr_dir.join(preserved).is_file(),
            "expected {preserved} to remain untouched"
        );
    }
}
