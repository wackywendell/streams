//! Bundle static integration assets for `streams setup`.
//!
//! Static assets (`skills/streams`, `integrations/herdr-app`,
//! `integrations/agy-plugin`, and `prompts/reporting.mjs`, `shared/*.mjs`) are generated into
//! `$OUT_DIR/embedded_assets.rs` via `include_bytes!`.

use std::{
    collections::BTreeSet,
    env,
    fmt::Write as _,
    fs,
    path::{Path, PathBuf},
};

struct AssetSpec {
    dest: String,
    source: String,
    executable: bool,
}

fn collect_recursive(
    root: &Path,
    source_dir: &str,
    dest_prefix: &str,
    executable: bool,
    out: &mut Vec<AssetSpec>,
    watched: &mut BTreeSet<String>,
) {
    watched.insert(source_dir.to_string());
    let mut entries: Vec<_> = fs::read_dir(root.join(source_dir))
        .unwrap_or_else(|e| panic!("read asset directory {source_dir}: {e}"))
        .map(|entry| entry.expect("read asset entry"))
        .collect();
    entries.sort_by_key(|entry| entry.file_name());

    for entry in entries {
        let name = entry
            .file_name()
            .into_string()
            .expect("UTF-8 asset filename");
        if name.starts_with('.') {
            continue;
        }
        let source = format!("{source_dir}/{name}");
        let dest = if dest_prefix.is_empty() {
            name.clone()
        } else {
            format!("{dest_prefix}/{name}")
        };
        let file_type = entry.file_type().expect("asset file type");
        if file_type.is_dir() {
            collect_recursive(root, &source, &dest, executable, out, watched);
        } else if file_type.is_file() {
            watched.insert(source.clone());
            out.push(AssetSpec {
                dest,
                source,
                executable,
            });
        }
    }
}

fn collect_matching_files(
    root: &Path,
    source_dir: &str,
    dest_prefix: &str,
    extension: &str,
    executable: bool,
    out: &mut Vec<AssetSpec>,
    watched: &mut BTreeSet<String>,
) {
    watched.insert(source_dir.to_string());
    let mut entries: Vec<_> = fs::read_dir(root.join(source_dir))
        .unwrap_or_else(|e| panic!("read asset directory {source_dir}: {e}"))
        .map(|entry| entry.expect("read asset entry"))
        .collect();
    entries.sort_by_key(|entry| entry.file_name());

    for entry in entries {
        let name = entry
            .file_name()
            .into_string()
            .expect("UTF-8 asset filename");
        if name.starts_with('.') {
            continue;
        }
        let file_type = entry.file_type().expect("asset file type");
        if !file_type.is_file() {
            continue;
        }
        if Path::new(&name).extension().and_then(|s| s.to_str()) != Some(extension) {
            continue;
        }
        let source = format!("{source_dir}/{name}");
        let dest = if dest_prefix.is_empty() {
            name
        } else {
            format!("{dest_prefix}/{name}")
        };
        watched.insert(source.clone());
        out.push(AssetSpec {
            dest,
            source,
            executable,
        });
    }
}

fn push_exact_file(
    root: &Path,
    source: &str,
    dest: &str,
    executable: bool,
    out: &mut Vec<AssetSpec>,
    watched: &mut BTreeSet<String>,
) {
    assert!(
        root.join(source).is_file(),
        "missing expected bundled asset: {source}"
    );
    watched.insert(source.to_string());
    out.push(AssetSpec {
        dest: dest.to_string(),
        source: source.to_string(),
        executable,
    });
}

fn write_bundle(code: &mut String, name: &str, mut assets: Vec<AssetSpec>) {
    assets.sort_by(|a, b| a.dest.cmp(&b.dest));
    assert!(!assets.is_empty(), "asset bundle {name} must not be empty");
    let mut seen = BTreeSet::new();
    writeln!(code, "pub const {name}: &[BundledFile] = &[").unwrap();
    for asset in assets {
        assert!(
            seen.insert(asset.dest.clone()),
            "duplicate asset destination {} in {name}",
            asset.dest
        );
        writeln!(
            code,
            "    BundledFile {{ path: {:?}, bytes: include_bytes!(concat!(env!(\"CARGO_MANIFEST_DIR\"), {:?})), executable: {} }},",
            asset.dest,
            format!("/{}", asset.source),
            asset.executable,
        )
        .unwrap();
    }
    writeln!(code, "];\n").unwrap();
}

fn main() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut watched = BTreeSet::new();

    // Shared Streams agent skill (`skills/streams`)
    let mut skill = Vec::new();
    collect_recursive(root, "skills/streams", "", false, &mut skill, &mut watched);

    // herdr-app Streams mod (`integrations/herdr-app`, excluding tests, package.json, layouts)
    let mut herdr_mod = Vec::new();
    push_exact_file(
        root,
        "integrations/herdr-app/mod.json",
        "mod.json",
        false,
        &mut herdr_mod,
        &mut watched,
    );
    collect_matching_files(
        root,
        "integrations/herdr-app",
        "",
        "js",
        false,
        &mut herdr_mod,
        &mut watched,
    );
    collect_matching_files(
        root,
        "integrations/herdr-app/icons",
        "icons",
        "svg",
        false,
        &mut herdr_mod,
        &mut watched,
    );

    // Optional standalone herdr-app layout
    let layout_source = "integrations/herdr-app/layouts/streams.json";
    assert!(
        root.join(layout_source).is_file(),
        "missing expected bundled asset: {layout_source}"
    );
    watched.insert("integrations/herdr-app/layouts".into());
    watched.insert(layout_source.into());

    // Antigravity CLI (`agy`) plugin (`integrations/agy-plugin` + shared `prompts/reporting.mjs`)
    let mut agy = Vec::new();
    push_exact_file(
        root,
        "integrations/agy-plugin/plugin.json",
        "plugin.json",
        false,
        &mut agy,
        &mut watched,
    );
    push_exact_file(
        root,
        "integrations/agy-plugin/hooks.json",
        "hooks.json",
        false,
        &mut agy,
        &mut watched,
    );
    collect_matching_files(
        root,
        "integrations/agy-plugin/scripts",
        "scripts",
        "mjs",
        true,
        &mut agy,
        &mut watched,
    );
    collect_matching_files(
        root,
        "integrations/agy-plugin/lib",
        "lib",
        "mjs",
        false,
        &mut agy,
        &mut watched,
    );
    push_exact_file(
        root,
        "prompts/reporting.mjs",
        "lib/reporting-prompts.mjs",
        false,
        &mut agy,
        &mut watched,
    );
    push_exact_file(
        root,
        "shared/streams-cli.mjs",
        "lib/shared/streams-cli.mjs",
        false,
        &mut agy,
        &mut watched,
    );
    push_exact_file(
        root,
        "shared/report-edits.mjs",
        "lib/shared/report-edits.mjs",
        false,
        &mut agy,
        &mut watched,
    );
    collect_recursive(
        root,
        "integrations/agy-plugin/skills",
        "skills",
        false,
        &mut agy,
        &mut watched,
    );
    collect_matching_files(
        root,
        "integrations/agy-plugin/rules",
        "rules",
        "md",
        false,
        &mut agy,
        &mut watched,
    );

    for path in watched {
        println!("cargo:rerun-if-changed={path}");
    }

    let mut code = String::from(
        "#[derive(Debug, Clone, Copy)]\n\
         pub struct BundledFile {\n\
             pub path: &'static str,\n\
             pub bytes: &'static [u8],\n\
             pub executable: bool,\n\
         }\n\n",
    );
    write_bundle(&mut code, "SKILL_FILES", skill);
    write_bundle(&mut code, "HERDR_APP_MOD_FILES", herdr_mod);
    writeln!(
        &mut code,
        "pub const HERDR_APP_LAYOUT_FILE: BundledFile = BundledFile {{ path: \"streams.json\", bytes: include_bytes!(concat!(env!(\"CARGO_MANIFEST_DIR\"), \"/{layout_source}\")), executable: false }};\n"
    )
    .unwrap();
    write_bundle(&mut code, "AGY_PLUGIN_FILES", agy);

    let out_dir = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR"));
    fs::write(out_dir.join("embedded_assets.rs"), code).expect("write embedded_assets.rs");
}
