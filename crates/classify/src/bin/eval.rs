//! Hearth Mail classifier evaluation CLI (GitHub issue #112 AC 14).
//!
//! Usage:
//!   cargo run -p hearth-classify --bin eval -- --synthetic --compare-baseline --gate
//!   cargo run -p hearth-classify --bin eval -- --db <sqlite-path> --labels <json-or-jsonl-path> [--compare-baseline] [--gate]
//!
//! Output is strictly counts and metrics ONLY — never prints any email subject, body, or sender address.

use std::path::PathBuf;
use std::process::ExitCode;

use hearth_classify::eval::{
    evaluate_legacy_8cat_baseline, evaluate_ship_gate, evaluate_simple_labels_pipeline,
    format_eval_output, load_eval_cases_from_db, synthetic_eval_dataset,
};
use hearth_classify::{ClassificationMode, RuleEvalOptions};

struct CliArgs {
    synthetic: bool,
    db_path: Option<PathBuf>,
    labels_path: Option<PathBuf>,
    compare_baseline: bool,
    gate: bool,
    json_output: bool,
}

fn parse_args() -> Result<CliArgs, String> {
    let mut args = std::env::args().skip(1);
    let mut parsed = CliArgs {
        synthetic: false,
        db_path: None,
        labels_path: None,
        compare_baseline: false,
        gate: false,
        json_output: false,
    };

    while let Some(flag) = args.next() {
        match flag.as_str() {
            "--synthetic" => parsed.synthetic = true,
            "--compare-baseline" => parsed.compare_baseline = true,
            "--gate" => parsed.gate = true,
            "--json" => parsed.json_output = true,
            "--db" => {
                let val = args
                    .next()
                    .ok_or_else(|| "--db requires a path argument".to_string())?;
                parsed.db_path = Some(PathBuf::from(val));
            }
            "--labels" => {
                let val = args
                    .next()
                    .ok_or_else(|| "--labels requires a path argument".to_string())?;
                parsed.labels_path = Some(PathBuf::from(val));
            }
            "--help" | "-h" => {
                print_usage();
                std::process::exit(0);
            }
            other => {
                return Err(format!("unknown argument: {other}"));
            }
        }
    }

    if !parsed.synthetic && (parsed.db_path.is_none() || parsed.labels_path.is_none()) {
        return Err(
            "specify either --synthetic or both --db <path> and --labels <path>".to_string(),
        );
    }
    if parsed.synthetic && (parsed.db_path.is_some() || parsed.labels_path.is_some()) {
        return Err("cannot combine --synthetic with --db/--labels".to_string());
    }

    Ok(parsed)
}

fn print_usage() {
    eprintln!(
        "Hearth Mail Classifier Eval Harness — Issue #112 (counts & metrics only)\n\
         \n\
         USAGE:\n\
         \tcargo run -p hearth-classify --bin eval -- --synthetic [--compare-baseline] [--gate] [--json]\n\
         \tcargo run -p hearth-classify --bin eval -- --db <path> --labels <path> [--compare-baseline] [--gate] [--json]\n"
    );
}

fn main() -> ExitCode {
    let args = match parse_args() {
        Ok(a) => a,
        Err(msg) => {
            eprintln!("error: {msg}");
            print_usage();
            return ExitCode::from(2);
        }
    };

    let (cases, sender_rules, options) = if args.synthetic {
        (
            synthetic_eval_dataset(),
            Vec::new(),
            RuleEvalOptions {
                include_default_allowlist: true,
            },
        )
    } else {
        let db_path = args.db_path.as_ref().expect("db_path checked");
        let labels_path = args.labels_path.as_ref().expect("labels_path checked");
        match load_eval_cases_from_db(db_path, labels_path) {
            Ok((cases, rules)) => {
                let has_allowlist = rules
                    .iter()
                    .any(|r| r.source.eq_ignore_ascii_case("allowlist"));
                (
                    cases,
                    rules,
                    RuleEvalOptions {
                        include_default_allowlist: !has_allowlist,
                    },
                )
            }
            Err(err) => {
                eprintln!("error: {err}");
                return ExitCode::from(1);
            }
        }
    };

    let gmail_report = evaluate_simple_labels_pipeline(
        &cases,
        &sender_rules,
        options,
        ClassificationMode::GmailCategories,
    );
    let fallback_report = evaluate_simple_labels_pipeline(
        &cases,
        &sender_rules,
        options,
        ClassificationMode::LocalFallback,
    );
    let legacy_baseline = if args.compare_baseline || args.gate {
        Some(evaluate_legacy_8cat_baseline(&cases, &sender_rules, options))
    } else {
        None
    };
    let gate = if args.gate {
        Some(evaluate_ship_gate(
            &gmail_report,
            Some(&fallback_report),
            legacy_baseline.as_ref(),
        ))
    } else {
        None
    };

    if args.json_output {
        let payload = serde_json::json!({
            "gmail_categories_mode": gmail_report,
            "local_fallback_mode": fallback_report,
            "legacy_8cat_baseline": legacy_baseline,
            "gate": gate,
        });
        println!(
            "{}",
            serde_json::to_string_pretty(&payload).expect("serialize eval report")
        );
    } else {
        print!(
            "{}",
            format_eval_output(
                &gmail_report,
                Some(&fallback_report),
                legacy_baseline.as_ref(),
                gate.as_ref(),
            )
        );
    }

    if let Some(gate_res) = gate {
        if !gate_res.passed {
            return ExitCode::from(1);
        }
    }

    ExitCode::SUCCESS
}
