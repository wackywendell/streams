//! Sync record transport tests organized into three focused tiers:
//! 1. This module: pure policies, state transitions, schedule math, and filesystem install (no Git).
//! 2. `coordination`: single-repo lock, re-checkpoint, validation-before-install, and skip rules via `FakeRemote`.
//! 3. `git_contracts`: genuine Git wire, temp-index merge, `insteadOf`, deadline, and server-hook contracts.

mod coordination;
mod git_contracts;

use super::*;
use crate::{
    model::{Goal, Record, Session, Stream, Title},
    storage::records::{RecordAddress, RecordChange, RecordInventory, RecordStore},
};
use std::collections::BTreeMap;

fn put(store: &FileRecordStore, record: Record) {
    store
        .save::<_, StorageError>(&RecordAddress::for_record(&record), |_, _| {
            Ok(RecordChange {
                record,
                outcome: (),
            })
        })
        .unwrap();
}

fn setup(path: &Path, host: &str) -> FileRecordStore {
    let store = FileRecordStore::new(path, host).unwrap();
    store.initialize().unwrap();
    put(
        &store,
        Record::Stream(Stream::new(host, "work", Title::new("Work", false), None).unwrap()),
    );
    put(
        &store,
        Record::Session(
            Session::new(host, "pi", "native", "work", Title::new("Work", false)).unwrap(),
        ),
    );
    store
}

fn transport(path: &Path, host: &str, remote: Option<&Path>) -> RecordSync {
    initialize(
        path,
        host,
        Strategy::Git,
        remote.map(|path| path.to_str().unwrap().into()),
        "records-v2",
    )
    .unwrap();
    RecordSync::open(path, host).unwrap()
}

fn bare(path: &Path) {
    fs::create_dir_all(path).unwrap();
    Git::new(path, 30.0)
        .run(&["init", "--quiet", "--bare"], None, None, &[0])
        .unwrap();
}

fn stream(store: &FileRecordStore, host: &str) -> Stream {
    let address = RecordAddress::stream(host, "work").unwrap();
    let read = store
        .with_reader::<_, StorageError>(|reader| reader.read(&address))
        .unwrap()
        .unwrap();
    let Record::Stream(stream) = read else {
        unreachable!()
    };
    stream
}

fn encode_record_entry(record: &Record) -> (PathBuf, Vec<u8>) {
    let addr = RecordAddress::for_record(record);
    let path = crate::file_store::records::relative_record_path(&addr).unwrap();
    let bytes = match record {
        Record::Stream(stream) => serde_json::to_vec(stream).unwrap(),
        Record::Session(session) => serde_json::to_vec(session).unwrap(),
        Record::Host(host) => serde_json::to_vec(host).unwrap(),
    };
    (path, bytes)
}

// ---------------------------------------------------------------------------
// Tier 1: Pure policies, state transitions, schedule math, and FS install
// ---------------------------------------------------------------------------

#[test]
fn local_only_transport_is_explicit_versioned_and_does_not_create_git_or_history() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path();
    setup(root, "host");
    assert!(crate::sync::open_backend(root, "host").is_err());
    initialize(root, "host", Strategy::None, None, "records-v2").unwrap();
    let sync = crate::sync::open_backend(root, "host").unwrap();
    assert_eq!(sync.strategy(), Strategy::None);
    assert!(!root.join(".git").exists());
    assert!(!root.join(".catalog-sync").exists());
    assert_eq!(sync.sync().sharing, SharingStatus::LocalOnly);
    assert!(read_last_sync(root).unwrap().is_none());
    assert!(RecordSync::open(root, "host").is_err());
    assert!(crate::sync::open_backend(root, "other").is_err());
    assert!(initialize(root, "host", Strategy::Git, None, "records-v2").is_err());
    fs::write(
        root.join(CONFIG),
        br#"{"version":2,"mode":{"strategy":"none"},"unknown":true}"#,
    )
    .unwrap();
    assert!(crate::sync::open_backend(root, "host").is_err());
}

#[test]
fn configure_transition_rules_validate_strategy_remote_and_branch_changes() {
    let none = TransportConfig {
        strategy: Strategy::None,
        remote: None,
        branch: None,
    };
    let git_local = TransportConfig {
        strategy: Strategy::Git,
        remote: None,
        branch: Some("main".into()),
    };
    let git_remote = TransportConfig {
        strategy: Strategy::Git,
        remote: Some("https://example.invalid/a.git".into()),
        branch: Some("main".into()),
    };

    assert_eq!(
        plan_configure_transition(&none, Strategy::None, RemoteUpdate::Keep, None).unwrap(),
        ConfigurePlan::KeepNone
    );
    assert!(
        plan_configure_transition(
            &none,
            Strategy::None,
            RemoteUpdate::Set("https://example.invalid/a.git".into()),
            None
        )
        .is_err()
    );
    assert!(
        plan_configure_transition(&none, Strategy::None, RemoteUpdate::Keep, Some("main")).is_err()
    );

    let err = plan_configure_transition(&git_local, Strategy::None, RemoteUpdate::Keep, None)
        .unwrap_err();
    assert!(err.to_string().contains("not implemented"), "{err}");

    assert_eq!(
        plan_configure_transition(
            &none,
            Strategy::Git,
            RemoteUpdate::Set("https://example.invalid/a.git".into()),
            None
        )
        .unwrap(),
        ConfigurePlan::InitGit {
            remote: Some("https://example.invalid/a.git".into()),
            branch: "main".into(),
        }
    );
    assert!(
        plan_configure_transition(
            &none,
            Strategy::Git,
            RemoteUpdate::Set("-bad-remote".into()),
            None
        )
        .is_err()
    );

    assert_eq!(
        plan_configure_transition(&git_remote, Strategy::Git, RemoteUpdate::Keep, Some("main"))
            .unwrap(),
        ConfigurePlan::UpdateGit {
            remote: Some("https://example.invalid/a.git".into()),
            branch: "main".into(),
            remote_changed: false,
        }
    );
    assert_eq!(
        plan_configure_transition(
            &git_remote,
            Strategy::Git,
            RemoteUpdate::Set("https://example.invalid/b.git".into()),
            None
        )
        .unwrap(),
        ConfigurePlan::UpdateGit {
            remote: Some("https://example.invalid/b.git".into()),
            branch: "main".into(),
            remote_changed: true,
        }
    );
    assert_eq!(
        plan_configure_transition(&git_remote, Strategy::Git, RemoteUpdate::Clear, None).unwrap(),
        ConfigurePlan::UpdateGit {
            remote: None,
            branch: "main".into(),
            remote_changed: true,
        }
    );
    assert!(
        plan_configure_transition(
            &git_remote,
            Strategy::Git,
            RemoteUpdate::Keep,
            Some("other")
        )
        .is_err()
    );
    assert!(
        plan_configure_transition(
            &git_remote,
            Strategy::Git,
            RemoteUpdate::Set("-bad-remote".into()),
            None
        )
        .is_err()
    );
}

#[test]
fn outgoing_host_guard_rejects_foreign_edits_and_deletions() {
    let own =
        Record::Stream(Stream::new("a-host", "work", Title::new("Own", false), None).unwrap());
    let foreign =
        Record::Stream(Stream::new("b-host", "work", Title::new("Foreign", false), None).unwrap());
    let (p_own, b_own) = encode_record_entry(&own);
    let (p_foreign, b_foreign) = encode_record_entry(&foreign);

    let previous = Tree::from([
        (p_own.clone(), b_own.clone()),
        (p_foreign.clone(), b_foreign.clone()),
    ]);

    // Own edit passes.
    let mut own_edited = previous.clone();
    own_edited.insert(p_own.clone(), b"modified".to_vec());
    check_outgoing_host(&previous, &own_edited, "a-host").unwrap();

    // Foreign edit is rejected.
    let mut foreign_edited = previous.clone();
    foreign_edited.insert(p_foreign.clone(), b"tampered".to_vec());
    let err = check_outgoing_host(&previous, &foreign_edited, "a-host").unwrap_err();
    assert!(err.to_string().contains("another producer"), "{err}");

    // Foreign deletion is also rejected.
    let mut foreign_deleted = previous.clone();
    foreign_deleted.remove(&p_foreign);
    let err = check_outgoing_host(&previous, &foreign_deleted, "a-host").unwrap_err();
    assert!(err.to_string().contains("another producer"), "{err}");
}

#[test]
fn sharing_status_classification_distinguishes_local_observe_and_publish_errors() {
    let definite = StorageError::new("rejected");
    let uncertain = StorageError::uncertain("timed out");

    assert_eq!(
        classify_sync_failure(SyncPhase::Local, &definite),
        SharingStatus::Blocked
    );
    assert_eq!(
        classify_sync_failure(SyncPhase::Local, &uncertain),
        SharingStatus::Blocked
    );
    // Pre-push timeout (no exit code during observe) is Failed, never Uncertain.
    assert_eq!(
        classify_sync_failure(SyncPhase::Observe, &definite),
        SharingStatus::Failed
    );
    assert_eq!(
        classify_sync_failure(SyncPhase::Observe, &uncertain),
        SharingStatus::Failed
    );
    // Clean non-zero rejection during publish is Failed; exit-less failure is Uncertain.
    assert_eq!(
        classify_sync_failure(SyncPhase::Publish, &definite),
        SharingStatus::Failed
    );
    assert_eq!(
        classify_sync_failure(SyncPhase::Publish, &uncertain),
        SharingStatus::Uncertain
    );
}

#[test]
fn plan_disjoint_merge_combines_disjoint_edits_additions_and_deletions() {
    let s_local =
        Record::Stream(Stream::new("h-local", "s1", Title::new("Local", false), None).unwrap());
    let s_remote =
        Record::Stream(Stream::new("h-rem", "s2", Title::new("Remote", false), None).unwrap());
    let s_remote_del =
        Record::Stream(Stream::new("h-rem", "s-del", Title::new("Gone", false), None).unwrap());
    let (p_local, b_local) = encode_record_entry(&s_local);
    let (p_remote, b_remote) = encode_record_entry(&s_remote);
    let (p_del, b_del) = encode_record_entry(&s_remote_del);

    let base_oids = BTreeMap::from([
        (p_local.clone(), "oid-l0".into()),
        (p_del.clone(), "oid-d0".into()),
    ]);
    let local_oids = BTreeMap::from([
        (p_local.clone(), "oid-l1".into()),
        (p_del.clone(), "oid-d0".into()),
    ]);
    let remote_oids = BTreeMap::from([
        (p_local.clone(), "oid-l0".into()),
        (p_remote.clone(), "oid-r1".into()),
    ]);
    let current = BTreeMap::from([(p_local.clone(), b_local.clone()), (p_del.clone(), b_del)]);
    let incoming = BTreeMap::from([(p_local.clone(), b_local), (p_remote.clone(), b_remote)]);

    let combined =
        plan_disjoint_merge(&base_oids, &local_oids, &remote_oids, current, &incoming).unwrap();
    assert_eq!(combined.len(), 2);
    assert!(combined.contains_key(&p_local));
    assert!(combined.contains_key(&p_remote));
    assert!(!combined.contains_key(&p_del));
}

#[test]
fn plan_disjoint_merge_refuses_same_file_divergence_even_on_distinct_fields() {
    let mut left_stream = Stream::new("owner", "work", Title::new("Work", false), None).unwrap();
    left_stream.goal = Some(Goal::new("left", None, false));
    let right_stream = Stream::new("owner", "work", Title::new("Right", false), None).unwrap();
    let (path, b_left) = encode_record_entry(&Record::Stream(left_stream));
    let (_, b_right) = encode_record_entry(&Record::Stream(right_stream));

    let base_oids = BTreeMap::from([(path.clone(), "oid-base".into())]);
    let local_oids = BTreeMap::from([(path.clone(), "oid-left".into())]);
    let remote_oids = BTreeMap::from([(path.clone(), "oid-right".into())]);
    let current = BTreeMap::from([(path.clone(), b_left)]);
    let incoming = BTreeMap::from([(path, b_right)]);

    let err =
        plan_disjoint_merge(&base_oids, &local_oids, &remote_oids, current, &incoming).unwrap_err();
    assert!(err.to_string().contains("same record file"), "{err}");
}

#[test]
fn plan_disjoint_merge_rejects_broken_membership_when_tips_are_valid_individually() {
    // Tip A deletes Stream `st1` (valid alone). Tip B adds Session `s1` in `st1` (valid alone).
    // Combined tree has an orphan Session whose Stream is missing -> must be rejected!
    let st = Record::Stream(Stream::new("h1", "st1", Title::new("Effort", false), None).unwrap());
    let sess =
        Record::Session(Session::new("h1", "pi", "s1", "st1", Title::new("Lane", false)).unwrap());
    let (p_st, b_st) = encode_record_entry(&st);
    let (p_sess, b_sess) = encode_record_entry(&sess);

    let base_oids = BTreeMap::from([(p_st.clone(), "oid-st0".into())]);
    // Local deletes st1; remote keeps st1 and adds sess.
    let local_oids = BTreeMap::new();
    let remote_oids = BTreeMap::from([
        (p_st.clone(), "oid-st0".into()),
        (p_sess.clone(), "oid-s1".into()),
    ]);
    let current = BTreeMap::new();
    let incoming = BTreeMap::from([(p_st, b_st), (p_sess, b_sess)]);

    let err =
        plan_disjoint_merge(&base_oids, &local_oids, &remote_oids, current, &incoming).unwrap_err();
    assert!(
        err.to_string().contains("same-host Stream is missing"),
        "{err}"
    );
}

#[test]
fn record_last_sync_preserves_succeeded_timestamp_on_failure_and_drives_schedule() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join(".catalog-local")).unwrap();
    let selection = Selection {
        version: 2,
        mode: Mode::Git {
            remote: Some("https://example.invalid/repo.git".into()),
            branch: "main".into(),
        },
    };
    write_json(&root.join(CONFIG), &selection).unwrap();

    // Before first sync, auto-sync is due when interval > 0 and disabled when interval == 0.
    assert!(is_auto_sync_due(root, 10, 1_000_000).unwrap());
    assert!(!is_auto_sync_due(root, 0, 1_000_000).unwrap());

    // First sync succeeds at t = 1_000_000.
    let ok = SyncResult::new(SharingStatus::Confirmed, LocalStatus::Committed);
    record_last_sync(root, &ok, 1_000_000).unwrap();
    let first = read_last_sync(root).unwrap().unwrap();
    assert!(!first.needs_attention);
    assert_eq!(first.attempted_at_ms, 1_000_000);
    assert_eq!(first.succeeded_at_ms, Some(1_000_000));

    // Not due within 10 minutes, due at >= 10 minutes.
    assert!(!is_auto_sync_due(root, 10, 1_000_000 + 599_999).unwrap());
    assert!(is_auto_sync_due(root, 10, 1_000_000 + 600_000).unwrap());

    // Subsequent failure preserves previous `succeeded_at_ms` and sets `needs_attention`.
    let fail =
        SyncResult::new(SharingStatus::Failed, LocalStatus::Unchanged).with_detail("network down");
    record_last_sync(root, &fail, 1_700_000).unwrap();
    let second = read_last_sync(root).unwrap().unwrap();
    assert!(second.needs_attention);
    assert_eq!(second.attempted_at_ms, 1_700_000);
    assert_eq!(second.succeeded_at_ms, Some(1_000_000));
    assert_eq!(second.detail, "network down");

    // Local-only (`strategy: none`) is never due for auto-sync.
    let none_selection = Selection {
        version: 2,
        mode: Mode::None,
    };
    write_json(&root.join(CONFIG), &none_selection).unwrap();
    assert!(!is_auto_sync_due(root, 10, 9_999_999).unwrap());
}

#[test]
fn finalize_sync_outcome_preserves_confirmed_sharing_when_last_sync_is_unwritable() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    // Place a directory where last-sync.json lives so atomic_write fails.
    fs::create_dir_all(root.join(LAST_SYNC)).unwrap();

    let res = finalize_sync_outcome(
        root,
        SyncResult::new(SharingStatus::Confirmed, LocalStatus::Committed),
        42_000,
    );
    assert_eq!(res.sharing, SharingStatus::Confirmed);
    assert_eq!(res.local, LocalStatus::RepairRequired);
    assert!(res.needs_attention());
    assert!(
        res.detail.contains("failed to record last sync state"),
        "{}",
        res.detail
    );
}

#[test]
fn install_writes_deletes_and_handles_missing_targets_idempotently() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("catalog");
    setup(&root, "host");
    let sync = RecordSync::from_config(&root, "host", None, "records-v2".into());
    let relative = PathBuf::from("hosts/host/streams/work.json");
    let artifact =
        crate::file_store::records::relative_artifact_path(&crate::artifacts::ArtifactKey {
            host: "host".into(),
            harness: "pi".into(),
            session: "native".into(),
            name: "report.md".into(),
        })
        .unwrap();

    let previous = sync.working().unwrap();
    // 1. Write new artifact file via install.
    let mut with_artifact = previous.clone();
    with_artifact.insert(artifact.clone(), b"artifact bytes\n".to_vec());
    sync.install(&previous, &with_artifact).unwrap();
    assert_eq!(fs::read(root.join(&artifact)).unwrap(), b"artifact bytes\n");

    // 2. Delete artifact file via install -> physical file removed from disk.
    sync.install(&with_artifact, &previous).unwrap();
    assert!(!root.join(&artifact).exists());

    // 3. Deleting an already-missing file is idempotent.
    let mut without_stream = previous.clone();
    without_stream.remove(&relative);
    fs::remove_file(root.join(&relative)).unwrap();
    sync.install(&previous, &without_stream).unwrap();
    assert!(!root.join(&relative).exists());
}

#[test]
fn install_refuses_symlinked_ancestors_and_leaf_for_both_replacement_and_deletion() {
    for replaced in [
        "hosts",
        "hosts/host",
        "hosts/host/streams",
        "hosts/host/streams/work.json",
    ] {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().join("catalog");
        setup(&root, "host");
        let sync = RecordSync::from_config(&root, "host", None, "records-v2".into());
        let relative = PathBuf::from("hosts/host/streams/work.json");
        let old = fs::read(root.join(&relative)).unwrap();
        let mut new = old.clone();
        new.push(b'\n');
        let previous = Tree::from([(relative.clone(), old.clone())]);
        let next = Tree::from([(relative.clone(), new)]);
        let outside = directory.path().join("outside");
        fs::rename(root.join(replaced), &outside).unwrap();
        std::os::unix::fs::symlink(&outside, root.join(replaced)).unwrap();
        assert!(sync.install(&previous, &next).is_err(), "{replaced}");
        assert!(sync.install(&previous, &Tree::new()).is_err(), "{replaced}");
        let suffix = relative.strip_prefix(replaced).unwrap();
        let retained = if suffix.as_os_str().is_empty() {
            outside
        } else {
            outside.join(suffix)
        };
        assert_eq!(fs::read(retained).unwrap(), old);
    }
}

#[test]
fn invalid_remote_during_init_leaves_no_partial_git_directory() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("catalog");
    setup(&root, "host");
    assert!(
        initialize(
            &root,
            "host",
            Strategy::Git,
            Some("-bad-remote".into()),
            "main",
        )
        .is_err()
    );
    assert!(!root.join(".git").exists());
    assert!(!root.join(CONFIG).exists());
}

#[test]
fn try_sync_skips_when_transport_lock_is_held() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("catalog");
    setup(&root, "host");
    let sync = RecordSync::from_config(&root, "host", None, "records-v2".into());
    let _held = crate::file_io::lock(&root.join(TRANSPORT_LOCK)).unwrap();
    assert!(sync.try_sync().is_none());
}
