//! Reproducible performance benchmark harness for issue #186 (local mail encryption).
//!
//! Measures:
//! 1. **Cold start** (real child process spawn -> encrypted DB open + migrations check + first inbox query)
//!    on both a small (100-message) and a 10,000-message populated encrypted DB.
//! 2. **Sync throughput** (writing 10,000 synthetic `example.com` messages in 500 batches of
//!    10 threads x 2 messages through the real `hearth-core` storage + contact-index path).
//!
//! All fixtures are strictly synthetic `@example.com` records and use a deterministic in-memory
//! key store so CI on macOS & Windows never touches real OS Keychain / Credential Manager.
//!
//! Run in release mode (apples-to-apples AFTER SQLCipher vs BEFORE plain SQLite):
//! ```text
//! cargo test -p hearth-core --release --test encryption_bench -- --ignored --nocapture
//! ```

use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Instant;

use chrono::{Duration, TimeZone, Utc};
use hearth_core::{
    index_threads_conn, inspect_db_file, open_or_migrate_encrypted_db, Database, DbFileState,
    DbKey, DbKeyStore, EmailAddress, KeyLookup,
};
use rusqlite::params;
use uuid::Uuid;

const ENV_CHILD_DB: &str = "HEARTH_BENCH_CHILD_DB";
const ENV_CHILD_EXPECTED_THREADS: &str = "HEARTH_BENCH_CHILD_EXPECTED_THREADS";
const ENV_COLD_START_RUNS: &str = "HEARTH_BENCH_COLD_START_RUNS";
const ENV_SYNC_RUNS: &str = "HEARTH_BENCH_SYNC_RUNS";

const ACCOUNT_ID: &str = "acc-bench-1";
const ACCOUNT_EMAIL: &str = "alex.bench@example.com";

const SMALL_THREADS: usize = 50; // 50 threads x 2 messages = 100 messages
const FULL_THREADS: usize = 5_000; // 5,000 threads x 2 messages = 10,000 messages
const MESSAGES_PER_THREAD: usize = 2;
const SYNC_BATCH_THREADS: usize = 10; // matches Gmail & IMAP `initial_sync_batch_size`

/// Deterministic synthetic key store for benchmark runs (never touches OS Keychain).
struct StaticBenchKeyStore;

impl DbKeyStore for StaticBenchKeyStore {
    fn load_key(&self) -> KeyLookup {
        KeyLookup::Found(DbKey::from_bytes([0x42u8; 32]))
    }

    fn store_key(&self, _key: &DbKey) -> std::result::Result<(), String> {
        Ok(())
    }

    fn delete_key(&self) -> std::result::Result<(), String> {
        Ok(())
    }
}

/// Single DB open seam exercising the full real encrypted startup path:
/// header inspect -> key lookup -> `PRAGMA key` -> `PRAGMA temp_store = MEMORY` ->
/// key verification -> WAL/FK -> `run_migrations`.
fn open_bench_db(path: &Path) -> Database {
    let opened = open_or_migrate_encrypted_db(path, &StaticBenchKeyStore, None)
        .expect("open encrypted benchmark database");
    opened.db
}

struct TempBenchDir {
    path: PathBuf,
}

impl TempBenchDir {
    fn new(prefix: &str) -> Self {
        let path = env::temp_dir().join(format!("hearth-{prefix}-{}", Uuid::new_v4()));
        fs::create_dir_all(&path).expect("create temp benchmark dir");
        Self { path }
    }

    fn db_path(&self, name: &str) -> PathBuf {
        self.path.join(name)
    }
}

impl Drop for TempBenchDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

struct SyntheticMessage {
    id: String,
    thread_id: String,
    provider_message_id: String,
    from_json: String,
    to_json: String,
    cc_json: String,
    bcc_json: String,
    subject: String,
    snippet: String,
    body_text: String,
    body_html: String,
    sent_at: String,
    is_unread: i64,
    headers_json: String,
    created_at: String,
    label_ids: Vec<&'static str>,
}

struct SyntheticThread {
    id: String,
    provider_thread_id: String,
    subject: String,
    snippet: String,
    participants_json: String,
    category_id: &'static str,
    is_unread: i64,
    is_starred: i64,
    last_message_at: String,
    created_at: String,
    updated_at: String,
    label_ids: Vec<&'static str>,
    messages: Vec<SyntheticMessage>,
}

fn build_synthetic_mailbox(thread_count: usize) -> Vec<SyntheticThread> {
    let base_time = Utc
        .with_ymd_and_hms(2026, 6, 1, 12, 0, 0)
        .single()
        .expect("valid base timestamp");
    let categories = [
        ("cat-important", "CATEGORY_PERSONAL"),
        ("cat-newsletters", "CATEGORY_PROMOTIONS"),
        ("cat-notifications", "CATEGORY_UPDATES"),
        ("cat-receipts", "CATEGORY_UPDATES"),
    ];
    let body_padding = "This is synthetic benchmark message content for example.com local storage performance testing. \
        Each message carries realistic paragraph text, quoted context, and HTML markup so SQLite page writes and WAL frames \
        reflect real mailbox sizes without using any real user data.\n\n";
    let repeated_text = body_padding.repeat(5); // ~1.3 KB body_text
    let repeated_html = format!(
        "<html><body><div class=\"mail-body\"><p>{}</p><p>{}</p></div></body></html>",
        body_padding.repeat(3),
        body_padding.repeat(3),
    ); // ~1.6 KB body_html

    let recipient = EmailAddress {
        name: Some("Alex Bench".to_string()),
        email: ACCOUNT_EMAIL.to_string(),
    };
    let to_json = serde_json::to_string(&vec![&recipient]).expect("serialize to_json");

    let mut threads = Vec::with_capacity(thread_count);
    for t_idx in 0..thread_count {
        let sender_bucket = t_idx % 250;
        let sender = EmailAddress {
            name: Some(format!("Sender {sender_bucket:03}")),
            email: format!("sender{sender_bucket:03}@example.com"),
        };
        let from_json = serde_json::to_string(&sender).expect("serialize from_json");
        let participants_json =
            serde_json::to_string(&vec![&sender, &recipient]).expect("serialize participants");
        let (category_id, cat_label) = categories[t_idx % categories.len()];

        let thread_id = format!("thr-bench-{t_idx:06}");
        let provider_thread_id = format!("pthr-bench-{t_idx:06}");
        let subject = format!("Quarterly project update #{t_idx:05} for team example.com");
        let snippet = format!(
            "Synthetic snippet for thread #{t_idx:05}: confirming timeline and deliverables on example.com."
        );
        let thread_time = base_time - Duration::minutes((thread_count - t_idx) as i64 * 3);
        let last_message_at = (thread_time + Duration::minutes(2)).to_rfc3339();
        let created_at = thread_time.to_rfc3339();
        let is_unread = if t_idx % 4 == 0 { 1 } else { 0 };
        let is_starred = if t_idx % 20 == 0 { 1 } else { 0 };

        let mut messages = Vec::with_capacity(MESSAGES_PER_THREAD);
        for m_idx in 0..MESSAGES_PER_THREAD {
            let msg_num = t_idx * MESSAGES_PER_THREAD + m_idx;
            let sent_at = (thread_time + Duration::minutes(m_idx as i64 * 2)).to_rfc3339();
            let msg_subject = if m_idx == 0 {
                subject.clone()
            } else {
                format!("Re: {subject}")
            };
            let headers_json = format!(
                "{{\"Message-ID\":\"<msg-{msg_num:06}@example.com>\",\"List-Id\":\"bench-{sender_bucket:03}.example.com\"}}"
            );
            messages.push(SyntheticMessage {
                id: format!("msg-bench-{msg_num:06}"),
                thread_id: thread_id.clone(),
                provider_message_id: format!("pmsg-bench-{msg_num:06}"),
                from_json: from_json.clone(),
                to_json: to_json.clone(),
                cc_json: "[]".to_string(),
                bcc_json: "[]".to_string(),
                subject: msg_subject,
                snippet: snippet.clone(),
                body_text: format!("Message #{msg_num:06} in thread #{t_idx:05}.\n\n{repeated_text}"),
                body_html: format!("<!-- msg-{msg_num:06} -->{repeated_html}"),
                sent_at: sent_at.clone(),
                is_unread,
                headers_json,
                created_at: sent_at,
                label_ids: vec!["INBOX", cat_label],
            });
        }

        threads.push(SyntheticThread {
            id: thread_id,
            provider_thread_id,
            subject,
            snippet,
            participants_json,
            category_id,
            is_unread,
            is_starred,
            last_message_at: last_message_at.clone(),
            created_at,
            updated_at: last_message_at,
            label_ids: vec!["INBOX", cat_label],
            messages,
        });
    }
    threads
}

fn seed_account(db: &Database) {
    let now = Utc
        .with_ymd_and_hms(2026, 6, 1, 0, 0, 0)
        .single()
        .expect("valid timestamp")
        .to_rfc3339();
    db.with_connection(|conn| {
        conn.execute(
            "INSERT OR IGNORE INTO accounts (id, provider, email, display_name, created_at, updated_at)
             VALUES (?1, 'gmail', ?2, 'Alex Bench', ?3, ?3)",
            params![ACCOUNT_ID, ACCOUNT_EMAIL, now],
        )?;
        Ok(())
    })
    .expect("seed synthetic account");
}

/// Writes a batch of fetched threads & messages in one transaction, mirroring
/// `src-tauri/src/storage.rs::upsert_fetched_threads_with_new_messages` (thread upsert,
/// labels/thread_labels, message upsert, message_labels, and `index_threads_conn`).
fn upsert_sync_batch(db: &Database, batch: &[SyntheticThread]) {
    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let mut batch_thread_ids = Vec::with_capacity(batch.len());

        for t in batch {
            tx.execute(
                "INSERT INTO threads (
                    id, account_id, provider_thread_id, subject, snippet, participants_json,
                    category_id, is_unread, is_starred, is_archived, is_trashed,
                    last_message_at, message_count, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 0, 0, ?10, ?11, ?12, ?13)
                 ON CONFLICT(id) DO UPDATE SET
                    subject = excluded.subject,
                    snippet = excluded.snippet,
                    participants_json = excluded.participants_json,
                    is_unread = excluded.is_unread,
                    is_starred = excluded.is_starred,
                    last_message_at = excluded.last_message_at,
                    message_count = excluded.message_count,
                    updated_at = excluded.updated_at",
                params![
                    t.id,
                    ACCOUNT_ID,
                    t.provider_thread_id,
                    t.subject,
                    t.snippet,
                    t.participants_json,
                    t.category_id,
                    t.is_unread,
                    t.is_starred,
                    t.last_message_at,
                    t.messages.len() as i64,
                    t.created_at,
                    t.updated_at,
                ],
            )?;

            tx.execute(
                "DELETE FROM thread_labels WHERE thread_id = ?1",
                params![t.id],
            )?;
            for provider_label_id in &t.label_ids {
                let kind_str = if provider_label_id.starts_with("CATEGORY_") {
                    "category"
                } else {
                    "system"
                };
                let label_id = format!("{ACCOUNT_ID}:{provider_label_id}");
                tx.execute(
                    "INSERT OR IGNORE INTO labels (id, account_id, provider_label_id, name, kind, color, created_at)
                     VALUES (?1, ?2, ?3, ?3, ?4, NULL, ?5)",
                    params![label_id, ACCOUNT_ID, provider_label_id, kind_str, t.updated_at],
                )?;
                tx.execute(
                    "INSERT OR IGNORE INTO thread_labels (thread_id, label_id)
                     SELECT ?1, id FROM labels WHERE account_id = ?2 AND provider_label_id = ?3",
                    params![t.id, ACCOUNT_ID, provider_label_id],
                )?;
            }

            for msg in &t.messages {
                tx.execute(
                    "INSERT INTO messages (
                        id, thread_id, account_id, provider_message_id,
                        from_json, to_json, cc_json, bcc_json,
                        subject, snippet, body_text, body_html,
                        sent_at, is_unread, is_draft, has_attachments, headers_json, created_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 0, 0, ?15, ?16)
                     ON CONFLICT(id) DO UPDATE SET
                        subject = excluded.subject,
                        snippet = excluded.snippet,
                        body_text = COALESCE(excluded.body_text, messages.body_text),
                        body_html = COALESCE(excluded.body_html, messages.body_html),
                        is_unread = excluded.is_unread,
                        headers_json = COALESCE(excluded.headers_json, messages.headers_json)",
                    params![
                        msg.id,
                        msg.thread_id,
                        ACCOUNT_ID,
                        msg.provider_message_id,
                        msg.from_json,
                        msg.to_json,
                        msg.cc_json,
                        msg.bcc_json,
                        msg.subject,
                        msg.snippet,
                        msg.body_text,
                        msg.body_html,
                        msg.sent_at,
                        msg.is_unread,
                        msg.headers_json,
                        msg.created_at,
                    ],
                )?;

                tx.execute(
                    "DELETE FROM message_labels WHERE message_id = ?1",
                    params![msg.id],
                )?;
                for provider_label_id in &msg.label_ids {
                    let kind_str = if provider_label_id.starts_with("CATEGORY_") {
                        "category"
                    } else {
                        "system"
                    };
                    let label_id = format!("{ACCOUNT_ID}:{provider_label_id}");
                    tx.execute(
                        "INSERT OR IGNORE INTO labels (id, account_id, provider_label_id, name, kind, color, created_at)
                         VALUES (?1, ?2, ?3, ?3, ?4, NULL, ?5)",
                        params![label_id, ACCOUNT_ID, provider_label_id, kind_str, t.updated_at],
                    )?;
                    tx.execute(
                        "INSERT OR IGNORE INTO message_labels (message_id, label_id)
                         SELECT ?1, id FROM labels WHERE account_id = ?2 AND provider_label_id = ?3",
                        params![msg.id, ACCOUNT_ID, provider_label_id],
                    )?;
                }
            }

            batch_thread_ids.push(t.id.clone());
        }

        index_threads_conn(&tx, &batch_thread_ids)?;
        tx.commit()?;
        Ok(())
    })
    .expect("upsert synthetic sync batch");
}

fn populate_mailbox(db: &Database, threads: &[SyntheticThread]) {
    for chunk in threads.chunks(SYNC_BATCH_THREADS) {
        upsert_sync_batch(db, chunk);
    }
}

fn checkpoint_and_size(db: &Database, db_path: &Path) -> u64 {
    db.with_connection(|conn| {
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
        Ok(())
    })
    .expect("checkpoint WAL");
    assert_eq!(
        inspect_db_file(db_path).expect("inspect encrypted bench db"),
        DbFileState::Encrypted,
        "benchmark DB must be SQLCipher-encrypted on disk"
    );
    fs::metadata(db_path).map(|m| m.len()).unwrap_or(0)
}

fn stats_f64(values: &[f64]) -> (f64, f64, f64) {
    assert!(!values.is_empty());
    let mut sorted = values.to_vec();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let n = sorted.len();
    let median = if n % 2 == 1 {
        sorted[n / 2]
    } else {
        (sorted[n / 2 - 1] + sorted[n / 2]) / 2.0
    };
    (median, sorted[0], sorted[n - 1])
}

fn parse_metric(stdout: &str, key: &str) -> Option<f64> {
    stdout.split_whitespace().find_map(|tok| {
        tok.strip_prefix(&format!("{key}="))
            .and_then(|v| v.parse::<f64>().ok())
    })
}

fn measure_cold_start(label: &str, db_path: &Path, expected_threads: usize, runs: usize) {
    let exe = env::current_exe().expect("current test executable path");

    // 1 warmup run to eliminate one-time binary loader noise.
    let warmup = Command::new(&exe)
        .args(["--exact", "bench_cold_start_child", "--nocapture"])
        .env(ENV_CHILD_DB, db_path)
        .env(ENV_CHILD_EXPECTED_THREADS, expected_threads.to_string())
        .output()
        .expect("spawn warmup child");
    assert!(
        warmup.status.success(),
        "warmup child failed: stdout={} stderr={}",
        String::from_utf8_lossy(&warmup.stdout),
        String::from_utf8_lossy(&warmup.stderr),
    );

    let mut wall_ms_runs = Vec::with_capacity(runs);
    let mut open_ms_runs = Vec::with_capacity(runs);
    let mut query_ms_runs = Vec::with_capacity(runs);

    for _ in 0..runs {
        let t0 = Instant::now();
        let output = Command::new(&exe)
            .args(["--exact", "bench_cold_start_child", "--nocapture"])
            .env(ENV_CHILD_DB, db_path)
            .env(ENV_CHILD_EXPECTED_THREADS, expected_threads.to_string())
            .output()
            .expect("spawn cold-start child");
        let wall_ms = t0.elapsed().as_secs_f64() * 1_000.0;
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success(),
            "cold-start child failed: stdout={stdout} stderr={}",
            String::from_utf8_lossy(&output.stderr),
        );
        wall_ms_runs.push(wall_ms);
        if let Some(open_ms) = parse_metric(&stdout, "open_ms") {
            open_ms_runs.push(open_ms);
        }
        if let Some(query_ms) = parse_metric(&stdout, "query_ms") {
            query_ms_runs.push(query_ms);
        }
    }

    let (wall_med, wall_min, wall_max) = stats_f64(&wall_ms_runs);
    let (open_med, open_min, open_max) = stats_f64(&open_ms_runs);
    let (query_med, query_min, query_max) = stats_f64(&query_ms_runs);
    println!(
        "BENCH cold_start[{label}] runs={runs} wall_median_ms={wall_med:.2} wall_min_ms={wall_min:.2} wall_max_ms={wall_max:.2} wall_all_ms={wall_ms_runs:?}"
    );
    println!(
        "BENCH cold_start[{label}] breakdown open_median_ms={open_med:.2} (min={open_min:.2}, max={open_max:.2}) query_median_ms={query_med:.2} (min={query_min:.2}, max={query_max:.2})"
    );
}

/// Child entry point spawned by `measure_cold_start`.
/// No-op when `HEARTH_BENCH_CHILD_DB` is not set so `cargo test --workspace` stays instantaneous.
#[test]
fn bench_cold_start_child() {
    let Ok(db_path_str) = env::var(ENV_CHILD_DB) else {
        return;
    };
    let expected_threads: usize = env::var(ENV_CHILD_EXPECTED_THREADS)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(50);

    let t_open = Instant::now();
    let db = open_bench_db(Path::new(&db_path_str));
    let open_ms = t_open.elapsed().as_secs_f64() * 1_000.0;

    let t_query = Instant::now();
    let accounts = db.list_accounts().expect("list_accounts");
    let categories = db.list_categories().expect("list_categories");
    let threads = db.list_threads(None, None, 50).expect("list_threads");
    let query_ms = t_query.elapsed().as_secs_f64() * 1_000.0;

    assert!(!accounts.is_empty(), "expected seeded account");
    assert!(!categories.is_empty(), "expected system categories");
    assert_eq!(
        threads.len(),
        expected_threads,
        "expected {expected_threads} inbox threads on first query"
    );

    println!(
        "CHILD_TIMING open_ms={open_ms:.3} query_ms={query_ms:.3} db_total_ms={:.3}",
        open_ms + query_ms
    );
}

#[test]
#[ignore = "run explicitly in release mode: cargo test -p hearth-core --release --test encryption_bench -- --ignored --nocapture"]
fn bench_encryption_performance() {
    let cold_runs: usize = env::var(ENV_COLD_START_RUNS)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(7);
    let sync_runs: usize = env::var(ENV_SYNC_RUNS)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(5);

    let full_mailbox = build_synthetic_mailbox(FULL_THREADS);
    let small_mailbox = &full_mailbox[..SMALL_THREADS];
    let total_messages = FULL_THREADS * MESSAGES_PER_THREAD;

    // 1. Cold start on small DB (100 messages / 50 threads)
    {
        let dir = TempBenchDir::new("cold-small");
        let db_path = dir.db_path("small.db");
        let db = open_bench_db(&db_path);
        seed_account(&db);
        populate_mailbox(&db, small_mailbox);
        let db_bytes = checkpoint_and_size(&db, &db_path);
        drop(db);
        println!(
            "BENCH fixture[small_100msgs] db_bytes={db_bytes} ({:.2} MB)",
            db_bytes as f64 / (1024.0 * 1024.0)
        );
        measure_cold_start("small_100msgs", &db_path, 50, cold_runs);
    }

    // 2. Sync throughput (10,000 messages = 5,000 threads x 2 msgs, 500 batches of 10 threads)
    //    Also reuse the final populated 10k DB for the 10k cold-start measurement.
    let mut sync_elapsed_ms_runs = Vec::with_capacity(sync_runs);
    let mut sync_mps_runs = Vec::with_capacity(sync_runs);
    let cold_10k_dir = TempBenchDir::new("cold-10k");
    let cold_10k_db_path = cold_10k_dir.db_path("mailbox-10k.db");
    let mut final_db_bytes = 0u64;

    for run_idx in 0..sync_runs {
        let is_last = run_idx + 1 == sync_runs;
        let scratch_dir = (!is_last).then(|| TempBenchDir::new("sync-10k"));
        let db_path = if let Some(ref d) = scratch_dir {
            d.db_path("sync.db")
        } else {
            cold_10k_db_path.clone()
        };

        let db = open_bench_db(&db_path);
        seed_account(&db);

        let t0 = Instant::now();
        populate_mailbox(&db, &full_mailbox);
        let elapsed = t0.elapsed();

        let elapsed_ms = elapsed.as_secs_f64() * 1_000.0;
        let mps = total_messages as f64 / elapsed.as_secs_f64();
        sync_elapsed_ms_runs.push(elapsed_ms);
        sync_mps_runs.push(mps);

        if is_last {
            final_db_bytes = checkpoint_and_size(&db, &db_path);
        }
        drop(db);
    }

    let (ms_med, ms_min, ms_max) = stats_f64(&sync_elapsed_ms_runs);
    let (mps_med, mps_min, mps_max) = stats_f64(&sync_mps_runs);
    println!(
        "BENCH sync_10k_msgs runs={sync_runs} messages={total_messages} batch_threads={SYNC_BATCH_THREADS} elapsed_median_ms={ms_med:.2} (min={ms_min:.2}, max={ms_max:.2}) throughput_median_mps={mps_med:.1} (min={mps_min:.1}, max={mps_max:.1})"
    );
    println!("BENCH sync_10k_msgs all_elapsed_ms={sync_elapsed_ms_runs:?}");
    println!("BENCH sync_10k_msgs all_throughput_mps={sync_mps_runs:?}");
    println!(
        "BENCH fixture[full_10k_msgs] db_bytes={final_db_bytes} ({:.2} MB)",
        final_db_bytes as f64 / (1024.0 * 1024.0)
    );

    // 3. Cold start on 10,000-message DB
    measure_cold_start("full_10k_msgs", &cold_10k_db_path, 50, cold_runs);
}
