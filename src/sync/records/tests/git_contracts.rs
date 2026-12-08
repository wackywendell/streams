//! Tier 3: Real-Git contract tests for genuine Git wire, index, `insteadOf`, deadline,
//! and server-hook behavior. Kept deliberately small and focused.

use super::*;
use crate::{
    application::artifacts::{WriteArtifact, delete_artifact, read_artifact, write_artifact},
    artifacts::ArtifactKey,
};
use std::os::unix::fs::PermissionsExt;
use std::sync::{Arc, Mutex};

#[test]
fn cross_host_unrelated_baselines_roundtrip_records_and_artifacts() {
    let dir = tempfile::tempdir().unwrap();
    let remote = dir.path().join("remote");
    bare(&remote);
    let a = dir.path().join("a");
    let b = dir.path().join("b");
    let a_records = setup(&a, "a-host");
    let b_records = setup(&b, "b-host");
    let a_sync = transport(&a, "a-host", Some(&remote));
    let b_sync = transport(&b, "b-host", Some(&remote));

    let key = ArtifactKey {
        host: "a-host".into(),
        harness: "pi".into(),
        session: "native".into(),
        name: "assessment.md".into(),
    };
    write_artifact(
        &a_records,
        "a-host",
        &WriteArtifact {
            harness: "pi".into(),
            session_id: "native".into(),
            name: key.name.clone(),
            description: "Findings".into(),
            content: Some("useful output\n".into()),
        },
    )
    .unwrap();

    // Unrelated histories join via bare remote; both hosts end with identical Git trees and installed files.
    assert_eq!(a_sync.sync().sharing, SharingStatus::Confirmed);
    assert_eq!(b_sync.sync().sharing, SharingStatus::Confirmed);
    assert_eq!(a_sync.sync().sharing, SharingStatus::Confirmed);
    assert_eq!(a_records.inventory().unwrap().len(), 4);
    assert_eq!(b_records.inventory().unwrap().len(), 4);
    assert_eq!(stream(&a_records, "b-host").host_id, "b-host");
    assert_eq!(stream(&b_records, "a-host").host_id, "a-host");
    assert_eq!(
        a_sync.git.files(&a_sync.git.head().unwrap()).unwrap(),
        b_sync.git.files(&b_sync.git.head().unwrap()).unwrap()
    );

    // Artifact content arrived on foreign replica and physical file is removed when owner deletes it.
    let artifact_path = crate::file_store::records::relative_artifact_path(&key).unwrap();
    assert_eq!(
        read_artifact(&b_records, &key).unwrap().content,
        "useful output\n"
    );
    assert_eq!(
        fs::read(b.join(&artifact_path)).unwrap(),
        b"useful output\n"
    );

    delete_artifact(&a_records, &key).unwrap();
    assert_eq!(a_sync.sync().sharing, SharingStatus::Confirmed);
    assert_eq!(b_sync.sync().sharing, SharingStatus::Confirmed);
    assert!(read_artifact(&b_records, &key).is_err());
    assert!(
        !b.join(&artifact_path).exists(),
        "deleted artifact file must be physically removed on replica"
    );
}

#[test]
fn local_init_configure_and_index_contract() {
    let dir = tempfile::tempdir().unwrap();

    // 1. Empty catalog before first save: init handles absent `hosts/` and provisions `.catalog-staging`.
    let empty_root = dir.path().join("empty");
    let empty_store = FileRecordStore::new(&empty_root, "host").unwrap();
    empty_store.initialize().unwrap();
    assert!(!empty_root.join(".catalog-staging").exists());
    let empty_sync = transport(&empty_root, "host", None);
    assert!(empty_root.join(".catalog-staging").is_dir());
    assert!(
        empty_sync
            .git
            .files(&empty_sync.git.head().unwrap())
            .unwrap()
            .is_empty()
    );

    // 2. Non-empty `none -> git` actually commits existing records in the initial Git commit
    //    and leaves `.git/config` with zero remotes.
    let root = dir.path().join("catalog");
    let records = setup(&root, "host");
    initialize(&root, "host", Strategy::None, None, "main").unwrap();
    configure(
        &root,
        "host",
        Strategy::Git,
        RemoteUpdate::Keep,
        Some("main"),
    )
    .unwrap();
    let sync = RecordSync::open(&root, "host").unwrap();
    let first_head = sync.git.head().unwrap();
    let initial_files = sync.git.files(&first_head).unwrap();
    let expected_stream = crate::file_store::records::relative_record_path(
        &RecordAddress::stream("host", "work").unwrap(),
    )
    .unwrap();
    let expected_session = crate::file_store::records::relative_record_path(
        &RecordAddress::session("host", "pi", "native").unwrap(),
    )
    .unwrap();
    assert!(initial_files.contains_key(expected_stream.to_str().unwrap()));
    assert!(initial_files.contains_key(expected_session.to_str().unwrap()));
    assert!(initial_files.keys().all(|p| p.starts_with("hosts/")));
    assert!(
        sync.git
            .text(&["remote"], None, None, &[0])
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        sync.git
            .text(&["config", "--get", "core.excludesFile"], None, None, &[0])
            .unwrap(),
        "/dev/null"
    );

    // 3. `add --force` ignores `core.excludesFile`, checkpoints only `hosts/`, and unchanged sync is a no-op.
    let ignore = dir.path().join("ignore");
    fs::write(&ignore, "hosts/**\n").unwrap();
    sync.git
        .run(
            &[
                "config",
                "--local",
                "core.excludesFile",
                ignore.to_str().unwrap(),
            ],
            None,
            None,
            &[0],
        )
        .unwrap();
    put(
        &records,
        Record::Stream(Stream::new("host", "added", Title::new("Added", false), None).unwrap()),
    );
    let committed = sync.sync();
    assert_eq!(committed.sharing, SharingStatus::LocalOnly);
    assert_eq!(committed.local, LocalStatus::Committed);
    let second_head = sync.git.head().unwrap();
    assert_ne!(second_head, first_head);
    let tracked = sync.git.files(&second_head).unwrap();
    assert!(tracked.contains_key("hosts/host/streams/added.json"));
    assert!(tracked.keys().all(|p| p.starts_with("hosts/")));
    assert_eq!(sync.sync().local, LocalStatus::Unchanged);
}

#[test]
fn divergent_temp_index_merge_handles_deletion_and_never_reads_base_blobs() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("catalog");
    let records = setup(&root, "a-host");
    let mut sync = transport(&root, "a-host", None);

    let b_stream =
        Record::Stream(Stream::new("b-host", "work", Title::new("B Work", false), None).unwrap());
    let b_sess = Record::Session(
        Session::new(
            "b-host",
            "pi",
            "native",
            "work",
            Title::new("B Lane", false),
        )
        .unwrap(),
    );
    let (p_bs, b_bs) = encode_record_entry(&b_stream);
    let (p_bsess, b_bsess) = encode_record_entry(&b_sess);
    let a_working = sync.working().unwrap();

    // 1. Disjoint divergent merge: base has a-host + b-host records; local edits a-host/work,
    //    remote deletes b-host/session. Real `read-tree -m --aggressive` produces a 2-parent
    //    merge commit without running `cat-file` after `merge-base`.
    let mut base_entries: Vec<(String, Vec<u8>)> = a_working
        .iter()
        .map(|(p, b)| (p.to_string_lossy().into_owned(), b.clone()))
        .collect();
    base_entries.push((p_bs.to_string_lossy().into_owned(), b_bs.clone()));
    base_entries.push((p_bsess.to_string_lossy().into_owned(), b_bsess.clone()));
    let base_refs: Vec<(&str, &[u8])> = base_entries
        .iter()
        .map(|(p, b)| (p.as_str(), b.as_slice()))
        .collect();
    let base_commit = coordination::commit_tree_in_local_db(&sync.git, None, &base_refs);

    let mut a_edited = stream(&records, "a-host");
    a_edited.goal = Some(Goal::new("independent local edit", None, false));
    put(&records, Record::Stream(a_edited));
    let a_after = sync.working().unwrap();
    let mut local_entries: Vec<(String, Vec<u8>)> = a_after
        .iter()
        .map(|(p, b)| (p.to_string_lossy().into_owned(), b.clone()))
        .collect();
    local_entries.push((p_bs.to_string_lossy().into_owned(), b_bs.clone()));
    local_entries.push((p_bsess.to_string_lossy().into_owned(), b_bsess));
    let local_refs: Vec<(&str, &[u8])> = local_entries
        .iter()
        .map(|(p, b)| (p.as_str(), b.as_slice()))
        .collect();
    let local_commit =
        coordination::commit_tree_in_local_db(&sync.git, Some(&base_commit), &local_refs);

    let mut remote_entries: Vec<(String, Vec<u8>)> = a_working
        .iter()
        .map(|(p, b)| (p.to_string_lossy().into_owned(), b.clone()))
        .collect();
    remote_entries.push((p_bs.to_string_lossy().into_owned(), b_bs));
    let remote_refs: Vec<(&str, &[u8])> = remote_entries
        .iter()
        .map(|(p, b)| (p.as_str(), b.as_slice()))
        .collect();
    let remote_commit =
        coordination::commit_tree_in_local_db(&sync.git, Some(&base_commit), &remote_refs);

    // Observe commands on a fresh uncached Git handle: after `merge-base`, `combine()` must inspect
    // `base_commit` via `ls-tree` ONLY and never invoke `cat-file` (merged blobs are already cached
    // from `local_commit` / `remote_commit`).
    let saw_merge_base = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let cat_file_after_merge_base = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let saw_mb = saw_merge_base.clone();
    let cf_after = cat_file_after_merge_base.clone();
    sync.git = Git::new(&root, 30.0).with_hook(Arc::new(Mutex::new(
        move |_: &Git, args: &[&str], _: Option<&[u8]>, _: Option<&Path>| {
            if args.first() == Some(&"merge-base") {
                saw_mb.store(true, std::sync::atomic::Ordering::SeqCst);
            } else if args.first() == Some(&"cat-file")
                && saw_mb.load(std::sync::atomic::Ordering::SeqCst)
            {
                cf_after.store(true, std::sync::atomic::Ordering::SeqCst);
            }
            None
        },
    )));

    let (merged_commit, combined) = sync
        .combine(&sync.git, &local_commit, &remote_commit)
        .unwrap();
    assert!(saw_merge_base.load(std::sync::atomic::Ordering::SeqCst));
    assert!(
        !cat_file_after_merge_base.load(std::sync::atomic::Ordering::SeqCst),
        "combine must compare merge-base by OID without calling cat-file on base blobs"
    );
    assert!(!combined.contains_key(&p_bsess));
    let a_stream_addr = RecordAddress::stream("a-host", "work").unwrap();
    let a_stream_path = crate::file_store::records::relative_record_path(&a_stream_addr).unwrap();
    let Record::Stream(merged_a) =
        crate::file_store::records::decode_record(&a_stream_addr, &combined[&a_stream_path])
            .unwrap()
    else {
        unreachable!()
    };
    assert_eq!(
        merged_a.goal.as_ref().map(|g| g.text.as_str()),
        Some("independent local edit")
    );
    let parents = sync
        .git
        .text(
            &["rev-list", "--parents", "-n", "1", &merged_commit],
            None,
            None,
            &[0],
        )
        .unwrap();
    let parts: Vec<&str> = parents.split_whitespace().collect();
    assert_eq!(
        parts,
        vec![merged_commit.as_str(), &local_commit, &remote_commit]
    );

    // 2. Undecodable historical blob in merge-base is NEVER read by `cat-file` when comparing OIDs.
    let mut broken_base_entries = base_entries;
    broken_base_entries.push((
        "hosts/legacy/streams/broken.json".into(),
        b"{not valid record json".to_vec(),
    ));
    let broken_base_refs: Vec<(&str, &[u8])> = broken_base_entries
        .iter()
        .map(|(p, b)| (p.as_str(), b.as_slice()))
        .collect();
    let broken_base = coordination::commit_tree_in_local_db(&sync.git, None, &broken_base_refs);
    let broken_blob_oid = sync
        .git
        .tree_oids(&broken_base)
        .unwrap()
        .remove(&PathBuf::from("hosts/legacy/streams/broken.json"))
        .unwrap();
    let left_clean =
        coordination::commit_tree_in_local_db(&sync.git, Some(&broken_base), &local_refs);
    let right_clean =
        coordination::commit_tree_in_local_db(&sync.git, Some(&broken_base), &remote_refs);

    let forbidden = broken_blob_oid;
    let guarded_git = Git::new(&root, 30.0).with_hook(Arc::new(Mutex::new(
        move |_: &Git, args: &[&str], input: Option<&[u8]>, _: Option<&Path>| {
            if args.first() == Some(&"cat-file")
                && let Some(stdin) = input
                && String::from_utf8_lossy(stdin).contains(&forbidden)
            {
                return Some(Err(GitError::new(
                    "combine must not read undecodable merge-base blob",
                    Some(1),
                )));
            }
            None
        },
    )));
    let err = sync
        .combine(&guarded_git, &left_clean, &right_clean)
        .unwrap_err();
    assert!(err.to_string().contains("same record file"), "{err}");
}

#[test]
fn git_instead_of_rewrites_resolve_and_publish_to_effective_remote() {
    let dir = tempfile::tempdir().unwrap();
    let remote = dir.path().join("remote");
    bare(&remote);
    let root = dir.path().join("catalog");
    setup(&root, "host");
    let logical_url = "https://rewrite.invalid/org/my-streams.git";
    initialize(
        &root,
        "host",
        Strategy::Git,
        Some(logical_url.into()),
        "records-v2",
    )
    .unwrap();
    let sync = RecordSync::open(&root, "host").unwrap();
    sync.git
        .run(
            &[
                "config",
                "--local",
                &format!("url.{}.insteadOf", remote.to_str().unwrap()),
                logical_url,
            ],
            None,
            None,
            &[0],
        )
        .unwrap();

    let health = sync.check();
    assert!(health.issues.is_empty(), "{health:?}");
    assert_eq!(health.remote.as_deref(), Some(logical_url));
    assert_eq!(
        health.effective_remote.as_deref(),
        Some(remote.to_str().unwrap())
    );
    let result = sync.sync();
    assert_eq!(result.sharing, SharingStatus::Confirmed, "{result:?}");
}

#[test]
fn sync_with_timeout_propagates_total_deadline_to_real_git_subprocess() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("catalog");
    setup(&root, "host");
    initialize(
        &root,
        "host",
        Strategy::Git,
        Some("ssh://example.invalid/repo.git".into()),
        "records-v2",
    )
    .unwrap();
    let sync = RecordSync::open(&root, "host").unwrap();
    // Wrap `sleep 30` in `sh -c` so Git's appended host/command args go to $0/$1 instead of
    // making BSD `sleep` exit immediately with a usage error.
    sync.git
        .run(
            &["config", "--local", "core.sshCommand", "sh -c 'sleep 30'"],
            None,
            None,
            &[0],
        )
        .unwrap();

    let start = std::time::Instant::now();
    let result = sync.sync_with_timeout(Some(0.6));
    let elapsed = start.elapsed();
    assert!(
        elapsed >= std::time::Duration::from_millis(400),
        "sync_with_timeout exited too early ({elapsed:?}) — did not actually hit deadline: {result:?}"
    );
    assert!(
        elapsed < std::time::Duration::from_secs(5),
        "sync_with_timeout must bound slow Git promptly ({elapsed:?})"
    );
    assert_eq!(result.sharing, SharingStatus::Failed, "{result:?}");
    let last = read_last_sync(&root).unwrap().unwrap();
    assert!(last.needs_attention);
    assert_eq!(last.sharing, SharingStatus::Failed);
    assert!(
        crate::file_io::try_lock(&root.join(TRANSPORT_LOCK))
            .unwrap()
            .is_some()
    );
}

#[test]
fn bare_pre_receive_hook_rejection_returns_failed_and_leaves_remote_ref_unchanged() {
    let dir = tempfile::tempdir().unwrap();
    let remote = dir.path().join("remote");
    bare(&remote);
    let hook = remote.join("hooks/pre-receive");
    fs::write(&hook, "#!/bin/sh\necho 'policy rejected' >&2\nexit 1\n").unwrap();
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();

    let root = dir.path().join("catalog");
    setup(&root, "host");
    let sync = transport(&root, "host", Some(&remote));
    let res = sync.sync();
    assert_eq!(res.sharing, SharingStatus::Failed, "{res:?}");
    let refs = Git::new(&remote, 30.0)
        .text(&["for-each-ref", "refs/heads/records-v2"], None, None, &[0])
        .unwrap();
    assert!(
        refs.is_empty(),
        "rejected push must leave remote ref absent"
    );
}
