//! Tier 2: Single-repo coordination tests via `FakeRemote`.
//! Exercises real OS locks, local re-checkpointing, validation before install/advance,
//! skip decisions, and last-sync persistence without spawning bare remotes or second producers.

use super::*;
use serde_json::json;
use std::sync::{Arc, Mutex};

type ObserveFn = Box<dyn Fn(&str) -> Result<Option<String>, StorageError> + Send + Sync>;
type PublishFn = Box<dyn Fn(&str) -> Result<(), StorageError> + Send + Sync>;

struct FakeRemote {
    on_observe: ObserveFn,
    on_publish: PublishFn,
}

impl RemoteExchange for FakeRemote {
    fn observe(&self, local_oid: &str) -> Result<Option<String>, StorageError> {
        (self.on_observe)(local_oid)
    }

    fn publish(&self, prepared_oid: &str) -> Result<(), StorageError> {
        (self.on_publish)(prepared_oid)
    }
}

/// Assert `.catalog.lock` is free while `.catalog-local/transport.lock` is held, then write a
/// local Stream goal update.
fn save_while_remote_busy(root: &Path, host: &str, goal: &str) -> Result<(), StorageError> {
    let catalog = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(root.join(".catalog.lock"))
        .unwrap();
    if catalog.try_lock().is_err() {
        return Err(invalid("catalog lock held during remote exchange"));
    }
    catalog.unlock().unwrap();
    let transport = fs::File::open(root.join(TRANSPORT_LOCK)).unwrap();
    assert!(
        transport.try_lock().is_err(),
        "sync must retain its own transport lock"
    );
    let records = FileRecordStore::new(root, host).unwrap();
    let mut current = stream(&records, host);
    current.goal = Some(Goal::new(goal, None, false));
    put(&records, Record::Stream(current));
    Ok(())
}

/// Create a commit directly in `git`'s local object DB (without touching HEAD or working files)
/// containing `entries` with optional `parent` commit OID.
pub(super) fn commit_tree_in_local_db(
    git: &Git,
    parent: Option<&str>,
    entries: &[(&str, &[u8])],
) -> String {
    let tmp = tempfile::tempdir().unwrap();
    let index = tmp.path().join("index");
    for (rel_path, bytes) in entries {
        let blob = git
            .text(&["hash-object", "-w", "--stdin"], Some(bytes), None, &[0])
            .unwrap();
        git.run(
            &[
                "update-index",
                "--add",
                "--cacheinfo",
                &format!("100644,{blob},{rel_path}"),
            ],
            None,
            Some(&index),
            &[0],
        )
        .unwrap();
    }
    let tree = git.text(&["write-tree"], None, Some(&index), &[0]).unwrap();
    let mut args = vec!["commit-tree", tree.as_str()];
    if let Some(p) = parent {
        args.push("-p");
        args.push(p);
    }
    git.text(&args, Some(b"Synthetic remote tip\n"), None, &[0])
        .unwrap()
}

#[test]
fn save_during_observe_keeps_catalog_writable_and_publishes_after_recheckpoint() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("catalog");
    let records = setup(&root, "host");
    let sync = transport(&root, "host", None);

    let published = Arc::new(Mutex::new(Vec::<String>::new()));
    let pub_capture = published.clone();
    let observed_root = root.clone();
    let remote = FakeRemote {
        on_observe: Box::new(move |_| {
            save_while_remote_busy(&observed_root, "host", "during-observe")?;
            Ok(None)
        }),
        on_publish: Box::new(move |oid| {
            pub_capture.lock().unwrap().push(oid.to_owned());
            Ok(())
        }),
    };

    let res = sync
        .sync_with_remote(true, &sync.git, Some(&remote))
        .unwrap();
    assert_eq!(res.sharing, SharingStatus::Confirmed, "{}", res.detail);
    assert_eq!(res.local, LocalStatus::Committed);
    let published_oids = published.lock().unwrap();
    assert_eq!(published_oids.len(), 1);
    let address = RecordAddress::stream("host", "work").unwrap();
    let rel = crate::file_store::records::relative_record_path(&address).unwrap();
    let tree = RecordSync::tree(&sync.git, &published_oids[0]).unwrap();
    let Record::Stream(published_stream) =
        crate::file_store::records::decode_record(&address, &tree[&rel]).unwrap()
    else {
        unreachable!()
    };
    assert_eq!(
        published_stream.goal.as_ref().map(|g| g.text.as_str()),
        Some("during-observe")
    );
    assert_eq!(
        stream(&records, "host")
            .goal
            .as_ref()
            .map(|g| g.text.as_str()),
        Some("during-observe")
    );
}

#[test]
fn save_during_publish_stays_local_until_next_sync() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("catalog");
    let records = setup(&root, "host");
    let sync = transport(&root, "host", None);
    let initial_head = sync.git.head().unwrap();

    let published = Arc::new(Mutex::new(Vec::<String>::new()));
    let pub_capture = published.clone();
    let publish_root = root.clone();
    let remote = FakeRemote {
        on_observe: Box::new(|_| Ok(None)),
        on_publish: Box::new(move |oid| {
            save_while_remote_busy(&publish_root, "host", "during-publish")?;
            pub_capture.lock().unwrap().push(oid.to_owned());
            Ok(())
        }),
    };

    let res = sync
        .sync_with_remote(true, &sync.git, Some(&remote))
        .unwrap();
    assert_eq!(res.sharing, SharingStatus::Confirmed, "{}", res.detail);
    // The first sync published the prepared snapshot (`initial_head`), NOT the concurrent save.
    assert_eq!(*published.lock().unwrap(), vec![initial_head]);
    assert_eq!(
        stream(&records, "host")
            .goal
            .as_ref()
            .map(|g| g.text.as_str()),
        Some("during-publish")
    );

    // Next sync checkpoints and publishes the concurrent save.
    let next_published = Arc::new(Mutex::new(Vec::<String>::new()));
    let next_capture = next_published.clone();
    let remote2 = FakeRemote {
        on_observe: Box::new(|_| Ok(None)),
        on_publish: Box::new(move |oid| {
            next_capture.lock().unwrap().push(oid.to_owned());
            Ok(())
        }),
    };
    let res2 = sync
        .sync_with_remote(true, &sync.git, Some(&remote2))
        .unwrap();
    assert_eq!(res2.sharing, SharingStatus::Confirmed, "{}", res2.detail);
    assert_eq!(res2.local, LocalStatus::Committed);
    let oids2 = next_published.lock().unwrap();
    assert_eq!(oids2.len(), 1);
    let address = RecordAddress::stream("host", "work").unwrap();
    let rel = crate::file_store::records::relative_record_path(&address).unwrap();
    let tree = RecordSync::tree(&sync.git, &oids2[0]).unwrap();
    let Record::Stream(s) =
        crate::file_store::records::decode_record(&address, &tree[&rel]).unwrap()
    else {
        unreachable!()
    };
    assert_eq!(
        s.goal.as_ref().map(|g| g.text.as_str()),
        Some("during-publish")
    );
}

#[test]
fn save_during_observe_conflicting_with_remote_commits_locally_before_refusal() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("catalog");
    let records = setup(&root, "owner");
    let sync = transport(&root, "owner", None);
    let base_head = sync.git.head().unwrap();

    // Synthesize a remote tip advancing `owner/work` from `base_head` with a different goal.
    let mut remote_stream = stream(&records, "owner");
    remote_stream.goal = Some(Goal::new("remote-edit", None, false));
    let (p_stream, b_stream) = encode_record_entry(&Record::Stream(remote_stream));
    let sess = Record::Session(
        Session::new("owner", "pi", "native", "work", Title::new("Work", false)).unwrap(),
    );
    let (p_sess, b_sess) = encode_record_entry(&sess);
    let remote_tip = commit_tree_in_local_db(
        &sync.git,
        Some(&base_head),
        &[
            (p_stream.to_str().unwrap(), &b_stream),
            (p_sess.to_str().unwrap(), &b_sess),
        ],
    );

    let observed_root = root.clone();
    let remote = FakeRemote {
        on_observe: Box::new(move |_| {
            // Concurrent local save touches the SAME record (`owner/work`) while observe is in flight.
            save_while_remote_busy(&observed_root, "owner", "local-during-observe")?;
            Ok(Some(remote_tip.clone()))
        }),
        on_publish: Box::new(|_| panic!("conflicting sync must never publish")),
    };

    let res = sync
        .sync_with_remote(true, &sync.git, Some(&remote))
        .unwrap();
    assert_eq!(res.sharing, SharingStatus::Blocked);
    assert_eq!(res.local, LocalStatus::Committed);
    assert!(res.detail.contains("same record file"), "{}", res.detail);
    // Local concurrent save was committed to HEAD and NOT overwritten by the remote tip.
    assert_ne!(sync.git.head().unwrap(), base_head);
    assert_eq!(
        stream(&records, "owner")
            .goal
            .as_ref()
            .map(|g| g.text.as_str()),
        Some("local-during-observe")
    );
    assert!(!root.join(".git/MERGE_HEAD").exists());
}

#[test]
fn foreign_working_tree_edit_blocks_before_remote_and_leaves_disk_untouched() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("catalog");
    setup(&root, "a-host");
    let sync = transport(&root, "a-host", None);
    let base_head = sync.git.head().unwrap();

    // Fast-forward import a foreign host's stream via FakeRemote.
    let foreign =
        Record::Stream(Stream::new("b-host", "work", Title::new("Foreign", false), None).unwrap());
    let (p_foreign, b_foreign) = encode_record_entry(&foreign);
    let mut tree_entries = sync.working().unwrap();
    tree_entries.insert(p_foreign.clone(), b_foreign);
    let entry_refs: Vec<(String, Vec<u8>)> = tree_entries
        .into_iter()
        .map(|(p, b)| (p.to_string_lossy().into_owned(), b))
        .collect();
    let slice: Vec<(&str, &[u8])> = entry_refs
        .iter()
        .map(|(p, b)| (p.as_str(), b.as_slice()))
        .collect();
    let foreign_tip = commit_tree_in_local_db(&sync.git, Some(&base_head), &slice);
    let import_remote = FakeRemote {
        on_observe: Box::new(move |_| Ok(Some(foreign_tip.clone()))),
        on_publish: Box::new(|_| panic!("pull-only import must not publish")),
    };
    assert_eq!(
        sync.sync_with_remote(true, &sync.git, Some(&import_remote))
            .unwrap()
            .sharing,
        SharingStatus::Confirmed
    );
    let synced_head = sync.git.head().unwrap();

    // Tamper with the foreign record on disk; sync must block BEFORE calling remote and leave files untouched.
    let foreign_path = root.join(&p_foreign);
    let mut tampered: serde_json::Value =
        serde_json::from_slice(&fs::read(&foreign_path).unwrap()).unwrap();
    tampered["goal"] = json!({"text": "foreign edit", "short": null, "manual": false});
    fs::write(&foreign_path, serde_json::to_vec(&tampered).unwrap()).unwrap();

    let unreachable_remote = FakeRemote {
        on_observe: Box::new(|_| panic!("blocked local checkpoint must not contact remote")),
        on_publish: Box::new(|_| panic!("blocked local checkpoint must not publish")),
    };
    let res = sync
        .sync_with_remote(true, &sync.git, Some(&unreachable_remote))
        .unwrap();
    assert_eq!(res.sharing, SharingStatus::Blocked);
    assert!(res.detail.contains("another producer"), "{}", res.detail);
    assert_eq!(sync.git.head().unwrap(), synced_head);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&fs::read(&foreign_path).unwrap()).unwrap(),
        tampered
    );
}

#[test]
fn incoming_broken_membership_fast_forward_is_rejected_before_install_or_ref_advance() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("catalog");
    setup(&root, "a-host");
    let sync = transport(&root, "a-host", None);
    let head_before = sync.git.head().unwrap();
    let working_before = sync.working().unwrap();

    // Build a fast-forward remote tip containing an orphan Session whose Stream does not exist.
    let orphan = Record::Session(
        Session::new(
            "b-host",
            "pi",
            "native",
            "missing",
            Title::new("Bad", false),
        )
        .unwrap(),
    );
    let (p_orphan, b_orphan) = encode_record_entry(&orphan);
    let mut bad_tree = working_before.clone();
    bad_tree.insert(p_orphan.clone(), b_orphan);
    let owned: Vec<(String, Vec<u8>)> = bad_tree
        .into_iter()
        .map(|(p, b)| (p.to_string_lossy().into_owned(), b))
        .collect();
    let refs: Vec<(&str, &[u8])> = owned
        .iter()
        .map(|(p, b)| (p.as_str(), b.as_slice()))
        .collect();
    let bad_tip = commit_tree_in_local_db(&sync.git, Some(&head_before), &refs);

    let remote = FakeRemote {
        on_observe: Box::new(move |_| Ok(Some(bad_tip.clone()))),
        on_publish: Box::new(|_| panic!("invalid incoming tree must never publish")),
    };
    let res = sync
        .sync_with_remote(true, &sync.git, Some(&remote))
        .unwrap();
    assert_eq!(res.sharing, SharingStatus::Blocked);
    assert_eq!(res.local, LocalStatus::Unchanged);
    assert!(
        res.detail.contains("same-host Stream is missing"),
        "{}",
        res.detail
    );
    assert_eq!(sync.git.head().unwrap(), head_before);
    assert!(!root.join(&p_orphan).exists());
    assert_eq!(sync.working().unwrap(), working_before);
}

#[test]
fn pull_only_and_noop_remote_tips_skip_publish_and_record_confirmed() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("catalog");
    let records = setup(&root, "a-host");
    let sync = transport(&root, "a-host", None);
    let head = sync.git.head().unwrap();

    // 1. Equal tip (no-op): never calls publish, local stays Unchanged.
    let noop_remote = FakeRemote {
        on_observe: Box::new(|local| Ok(Some(local.to_owned()))),
        on_publish: Box::new(|_| panic!("noop sync must never publish")),
    };
    let noop = sync
        .sync_with_remote(true, &sync.git, Some(&noop_remote))
        .unwrap();
    assert_eq!(noop.sharing, SharingStatus::Confirmed);
    assert_eq!(noop.local, LocalStatus::Unchanged);

    // 2. Pull-only fast-forward tip: installs foreign record, advances HEAD, never calls publish.
    let foreign =
        Record::Stream(Stream::new("b-host", "work", Title::new("Remote", false), None).unwrap());
    let (p_foreign, b_foreign) = encode_record_entry(&foreign);
    let mut next_tree = sync.working().unwrap();
    next_tree.insert(p_foreign.clone(), b_foreign);
    let owned: Vec<(String, Vec<u8>)> = next_tree
        .into_iter()
        .map(|(p, b)| (p.to_string_lossy().into_owned(), b))
        .collect();
    let refs: Vec<(&str, &[u8])> = owned
        .iter()
        .map(|(p, b)| (p.as_str(), b.as_slice()))
        .collect();
    let pull_tip = commit_tree_in_local_db(&sync.git, Some(&head), &refs);

    let pull_remote = FakeRemote {
        on_observe: Box::new(move |_| Ok(Some(pull_tip.clone()))),
        on_publish: Box::new(|_| panic!("pull-only sync must never publish")),
    };
    let pulled = sync
        .sync_with_remote(true, &sync.git, Some(&pull_remote))
        .unwrap();
    assert_eq!(pulled.sharing, SharingStatus::Confirmed);
    assert_eq!(pulled.local, LocalStatus::Committed);
    assert_eq!(stream(&records, "b-host").title.text, "Remote");
}

#[test]
fn observe_failure_persists_last_sync_and_releases_transport_lock() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("catalog");
    setup(&root, "host");
    let sync = transport(&root, "host", None);

    let remote = FakeRemote {
        on_observe: Box::new(|_| Err(StorageError::uncertain("catalog sync timed out"))),
        on_publish: Box::new(|_| panic!("must not publish after observe failure")),
    };
    let res = sync
        .sync_with_remote(true, &sync.git, Some(&remote))
        .unwrap();
    assert_eq!(res.sharing, SharingStatus::Failed);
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
fn sync_backend_trait_dispatches_git_backend_and_records_last_sync() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("git");
    setup(&root, "host");
    initialize(&root, "host", Strategy::Git, None, "main").unwrap();
    let backend = crate::sync::open_backend(&root, "host").unwrap();
    assert_eq!(backend.strategy(), Strategy::Git);
    assert_eq!(backend.sync().sharing, SharingStatus::LocalOnly);
    let last = read_last_sync(&root).unwrap().unwrap();
    assert!(!last.needs_attention);
    assert_eq!(last.sharing, SharingStatus::LocalOnly);
    assert_eq!(last.succeeded_at_ms, Some(last.attempted_at_ms));
}
