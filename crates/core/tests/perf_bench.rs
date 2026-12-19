//! Reproducible performance benchmark suite for Hearth Mail's SQLite/SQLCipher
//! and secret-store hot paths.
//!
//! All data is strictly synthetic (`@example.com`). Run in release mode:
//! ```text
//! cargo test -p hearth-core --release --test perf_bench -- --ignored --nocapture
//! ```

use std::env;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Barrier};
use std::thread;
use std::time::{Duration as StdDuration, Instant};

use chrono::{Duration, TimeZone, Utc};
use hearth_core::db::ThreadQuery;
use hearth_core::{
    extract_searchable_body, open_or_migrate_encrypted_db, Database, DbKey, DbKeyStore,
    EmailAddress, KeyLookup, KeychainSecretStore, SecretStore,
};
use rusqlite::params;
use uuid::Uuid;

struct StaticKeyStore;

impl DbKeyStore for StaticKeyStore {
    fn load_key(&self) -> KeyLookup {
        KeyLookup::Found(DbKey::from_bytes([0x5au8; 32]))
    }
    fn store_key(&self, _key: &DbKey) -> std::result::Result<(), String> {
        Ok(())
    }
    fn delete_key(&self) -> std::result::Result<(), String> {
        Ok(())
    }
}

struct TempDirGuard(PathBuf);
impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let p = env::temp_dir().join(format!("hearth-{prefix}-{}", Uuid::new_v4()));
        fs::create_dir_all(&p).expect("create temp dir");
        Self(p)
    }
}
impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn seed_realistic_mailbox(db: &Database, total_threads: usize) {
    let base = Utc.with_ymd_and_hms(2026, 6, 1, 0, 0, 0).unwrap();
    let cats = [
        ("cat-primary", "CATEGORY_PERSONAL"),
        ("cat-updates", "CATEGORY_UPDATES"),
        ("cat-promotions", "CATEGORY_PROMOTIONS"),
        ("cat-social", "CATEGORY_SOCIAL"),
    ];

    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO accounts (id, provider, email, created_at, updated_at)
             VALUES ('acc-bench', 'gmail', 'owner@example.com', ?1, ?1)",
            params![base.to_rfc3339()],
        )?;

        for (_, prov_lbl) in &cats {
            tx.execute(
                "INSERT OR IGNORE INTO labels (id, account_id, provider_label_id, name, kind, created_at)
                 VALUES (?1, 'acc-bench', ?2, ?2, 'category', ?3)",
                params![format!("acc-bench:{prov_lbl}"), prov_lbl, base.to_rfc3339()],
            )?;
        }
        for sys_lbl in ["INBOX", "SPAM", "SENT", "UNREAD"] {
            tx.execute(
                "INSERT OR IGNORE INTO labels (id, account_id, provider_label_id, name, kind, created_at)
                 VALUES (?1, 'acc-bench', ?2, ?2, 'system', ?3)",
                params![format!("acc-bench:{sys_lbl}"), sys_lbl, base.to_rfc3339()],
            )?;
        }

        let mut ins_thread = tx.prepare(
            "INSERT INTO threads (
                id, account_id, provider_thread_id, subject, snippet, participants_json,
                category_id, is_unread, is_starred, is_archived, last_message_at, message_count,
                created_at, updated_at
             ) VALUES (?1, 'acc-bench', ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 2, ?9, ?9)",
        )?;
        let mut ins_msg = tx.prepare(
            "INSERT INTO messages (
                id, thread_id, account_id, provider_message_id, from_json, to_json,
                subject, snippet, body_text, body_html, search_text, sent_at,
                has_attachments, created_at
             ) VALUES (?1, ?2, 'acc-bench', ?1, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 0, ?10)",
        )?;
        let mut ins_tl = tx.prepare(
            "INSERT OR IGNORE INTO thread_labels (thread_id, label_id) VALUES (?1, ?2)",
        )?;

        let recipient_json = serde_json::to_string(&vec![EmailAddress {
            name: Some("Owner".to_string()),
            email: "owner@example.com".to_string(),
        }])
        .unwrap();

        for i in 0..total_threads {
            let ts = (base + Duration::minutes(i as i64)).to_rfc3339();
            let tid = format!("thr-{i:05}");
            let is_spam = i % 50 == 0; // 2% spam (~100 rows)
            let is_archived = !is_spam && i % 3 == 0; // ~33% archived
            let is_needle = i == 42 || i == 1501 || i == 4201;
            let (cat_id, prov_lbl) = if is_spam {
                ("cat-spam", "SPAM")
            } else {
                cats[i % cats.len()]
            };

            let subject = if is_needle {
                format!("Quarterly Austin Itinerary #{i}")
            } else {
                format!("Synthetic Project Digest #{i}")
            };
            let html = if is_needle {
                format!("<div>Confirmed boarding pass for Austin flight #{i}.</div>")
            } else {
                format!("<div>Routine update #{i} with synthetic notes for benchmarking.</div>")
            };
            let clean = extract_searchable_body(None, Some(&html));
            let from_json = format!(
                "{{\"name\":\"Sender {}\",\"email\":\"sender{}@example.com\"}}",
                i % 200,
                i % 200
            );

            ins_thread.execute(params![
                tid,
                subject,
                &clean[..clean.len().min(100)],
                format!("[{from_json}]"),
                cat_id,
                if i % 4 == 0 { 1 } else { 0 },
                if is_needle { 1 } else { 0 },
                if is_archived { 1 } else { 0 },
                ts,
            ])?;

            if is_spam {
                ins_tl.execute(params![tid, "acc-bench:SPAM"])?;
            } else {
                if !is_archived {
                    ins_tl.execute(params![tid, "acc-bench:INBOX"])?;
                }
                ins_tl.execute(params![tid, format!("acc-bench:{prov_lbl}")])?;
            }

            for m in 0..2 {
                ins_msg.execute(params![
                    format!("msg-{i:05}-{m}"),
                    tid,
                    from_json,
                    recipient_json,
                    subject,
                    &clean[..clean.len().min(100)],
                    Option::<String>::None,
                    html,
                    clean,
                    ts,
                ])?;
            }
        }
        drop(ins_tl);
        drop(ins_msg);
        drop(ins_thread);
        tx.commit()?;
        Ok(())
    })
    .expect("seed mailbox");
}

fn measure_ms(iters: usize, mut f: impl FnMut()) -> (f64, f64) {
    let mut samples = Vec::with_capacity(iters);
    for _ in 0..iters {
        let t0 = Instant::now();
        f();
        samples.push(t0.elapsed().as_secs_f64() * 1000.0);
    }
    samples.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let mean = samples.iter().sum::<f64>() / samples.len() as f64;
    let p50 = samples[samples.len() / 2];
    (p50, mean)
}

#[test]
#[ignore = "run explicitly with --release -- --ignored --nocapture"]
fn bench_sqlite_queries_and_wal_concurrency() {
    let dir = TempDirGuard::new("perf-bench");
    let db_path = dir.0.join("bench.db");
    let opened = open_or_migrate_encrypted_db(&db_path, &StaticKeyStore, None)
        .expect("open encrypted bench db");
    let db = opened.db;
    seed_realistic_mailbox(&db, 5_000);

    // Warm page cache
    let _ = db
        .query_threads(ThreadQuery {
            limit: 100,
            ..Default::default()
        })
        .unwrap();

    let (all_p50, all_mean) = measure_ms(20, || {
        let rows = db
            .query_threads(ThreadQuery {
                limit: 100,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(rows.len(), 100);
    });

    let (spam_p50, spam_mean) = measure_ms(20, || {
        let rows = db
            .query_threads(ThreadQuery {
                folder: Some("spam"),
                limit: 100,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(rows.len(), 100);
    });

    let (inbox_p50, inbox_mean) = measure_ms(20, || {
        let rows = db
            .query_threads(ThreadQuery {
                folder: Some("inbox"),
                limit: 100,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(rows.len(), 100);
    });

    let (fts_p50, fts_mean) = measure_ms(20, || {
        let rows = db
            .query_threads(ThreadQuery {
                text: Some("boarding austin"),
                limit: 50,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(rows.len(), 3);
    });

    // Concurrency test: measure UI read latency while a background writer holds
    // a 60ms write transaction (simulating a sync upsert + contact index batch).
    let barrier = Arc::new(Barrier::new(2));
    let db_writer = db.clone();
    let b_writer = Arc::clone(&barrier);
    let writer_handle = thread::spawn(move || {
        db_writer
            .with_connection(|conn| {
                let tx = conn.unchecked_transaction()?;
                tx.execute(
                    "UPDATE threads SET updated_at = updated_at WHERE id = 'thr-00001'",
                    [],
                )?;
                b_writer.wait();
                thread::sleep(StdDuration::from_millis(60));
                tx.commit()?;
                Ok(())
            })
            .unwrap();
    });

    barrier.wait();
    thread::sleep(StdDuration::from_millis(2));
    let t_read = Instant::now();
    let concurrent_rows = db
        .query_threads(ThreadQuery {
            limit: 100,
            ..Default::default()
        })
        .unwrap();
    let read_under_write_ms = t_read.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(concurrent_rows.len(), 100);
    writer_handle.join().unwrap();

    // SecretStore lookup benchmark (nonexistent synthetic probe key — never touches real secrets).
    let store = KeychainSecretStore::default();
    let t_sec = Instant::now();
    for _ in 0..50 {
        let _ = store.get_secret("hearth.bench.nonexistent_probe_key");
    }
    let keychain_50_ms = t_sec.elapsed().as_secs_f64() * 1000.0;

    println!("=== HEARTH RUST PERF BENCH (5,000 threads / 10,000 msgs, SQLCipher) ===");
    println!("query_threads(folder=None)  [loadInboxPages]: p50={all_p50:.2}ms  mean={all_mean:.2}ms");
    println!("query_threads(folder=spam)  [loadSpamThreads]: p50={spam_p50:.2}ms  mean={spam_mean:.2}ms");
    println!("query_threads(folder=inbox) [inbox]:          p50={inbox_p50:.2}ms  mean={inbox_mean:.2}ms");
    println!("query_threads(fts5)         [search]:         p50={fts_p50:.2}ms  mean={fts_mean:.2}ms");
    println!("read_under_60ms_write_tx    [WAL contention]: {read_under_write_ms:.2}ms");
    println!("keychain_50x_get_secret     [OS Keychain]:    {keychain_50_ms:.2}ms ({:.2}ms/call)", keychain_50_ms / 50.0);
}
