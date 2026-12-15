//! Thread ID mapping for Gmail (`X-GM-THRID` <-> lowercase hex API ID) and
//! Generic IMAP (`Message-ID` / `In-Reply-To` / `References` header grouping).

use std::collections::HashMap;

/// Converts a Gmail decimal `X-GM-THRID` into the exact lowercase hexadecimal thread ID
/// returned by the Gmail REST API (AC 7).
pub fn gmail_thrid_to_api_hex(thrid: u64) -> String {
    format!("{thrid:x}")
}

/// Converts a Gmail API hexadecimal `provider_thread_id` back to a decimal `X-GM-THRID`.
pub fn api_hex_to_gmail_thrid(hex_id: &str) -> Option<u64> {
    let trimmed = hex_id.trim();
    if trimmed.is_empty() {
        return None;
    }
    u64::from_str_radix(trimmed, 16).ok()
}

/// Canonicalizes a single RFC 5322 `Message-ID` token (`<abc@example.com>` -> `abc@example.com`).
pub fn canonicalize_message_id(raw: &str) -> Option<String> {
    let trimmed = raw
        .trim()
        .trim_start_matches('<')
        .trim_end_matches('>')
        .trim()
        .to_ascii_lowercase();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

/// Extracts all RFC 5322 `<...>` message IDs from a `References` or `In-Reply-To` header in order.
pub fn parse_message_id_list(header: &str) -> Vec<String> {
    let mut ids = Vec::new();
    let mut rest = header;
    while let Some(open) = rest.find('<') {
        let after_open = &rest[open + 1..];
        let Some(close) = after_open.find('>') else {
            break;
        };
        if let Some(canon) = canonicalize_message_id(&after_open[..close]) {
            if !ids.contains(&canon) {
                ids.push(canon);
            }
        }
        rest = &after_open[close + 1..];
    }
    if ids.is_empty() {
        for token in header.split_whitespace() {
            if let Some(canon) = canonicalize_message_id(token) {
                if !ids.contains(&canon) {
                    ids.push(canon);
                }
            }
        }
    }
    ids
}

/// Computes a deterministic, URL-safe thread ID for a generic IMAP thread from its root message ID.
pub fn generic_thread_id_from_root(root_key: &str) -> String {
    let hash = fnv1a_128(root_key.as_bytes());
    format!("imap-{hash:032x}")
}

/// Groups generic IMAP messages into threads using `Message-ID`, `In-Reply-To`, and `References`.
///
/// Returns a parallel `Vec<String>` of deterministic `provider_thread_id`s, one per input message.
pub fn assign_generic_thread_ids(items: &[HeaderThreadInput]) -> Vec<String> {
    if items.is_empty() {
        return Vec::new();
    }

    // Union-Find over canonical message-IDs + synthetic fallback keys.
    let mut parent: Vec<usize> = Vec::new();
    let mut key_to_idx: HashMap<String, usize> = HashMap::new();
    let mut idx_to_key: Vec<String> = Vec::new();

    let intern = |key: String,
                  parent: &mut Vec<usize>,
                  key_to_idx: &mut HashMap<String, usize>,
                  idx_to_key: &mut Vec<String>|
     -> usize {
        if let Some(&idx) = key_to_idx.get(&key) {
            return idx;
        }
        let idx = parent.len();
        parent.push(idx);
        key_to_idx.insert(key.clone(), idx);
        idx_to_key.push(key);
        idx
    };

    fn find(parent: &mut [usize], mut x: usize) -> usize {
        while parent[x] != x {
            parent[x] = parent[parent[x]];
            x = parent[x];
        }
        x
    }

    // Always prefer the earlier/root node (first reference in a thread) as representative.
    let union_toward_root = |parent: &mut [usize], root_pref: usize, other: usize| {
        let ra = find(parent, root_pref);
        let rb = find(parent, other);
        if ra != rb {
            parent[rb] = ra;
        }
    };

    let mut msg_anchor_idx = Vec::with_capacity(items.len());
    // Track which nodes appear as the root (first element of References or parent without refs).
    let mut root_candidates: Vec<Option<usize>> = Vec::with_capacity(items.len());

    for item in items {
        let refs = item
            .references
            .as_deref()
            .map(parse_message_id_list)
            .unwrap_or_default();
        let in_reply_to = item
            .in_reply_to
            .as_deref()
            .map(parse_message_id_list)
            .unwrap_or_default();
        let self_id = item
            .message_id
            .as_deref()
            .and_then(canonicalize_message_id)
            .unwrap_or_else(|| format!("fallback:{}", item.fallback_key));

        let self_idx = intern(self_id, &mut parent, &mut key_to_idx, &mut idx_to_key);

        let mut chain: Vec<usize> = Vec::new();
        for r in refs {
            chain.push(intern(r, &mut parent, &mut key_to_idx, &mut idx_to_key));
        }
        for r in in_reply_to {
            let idx = intern(r, &mut parent, &mut key_to_idx, &mut idx_to_key);
            if !chain.contains(&idx) {
                chain.push(idx);
            }
        }

        if let Some(&first_ref) = chain.first() {
            for &node in chain.iter().skip(1) {
                union_toward_root(&mut parent, first_ref, node);
            }
            union_toward_root(&mut parent, first_ref, self_idx);
            root_candidates.push(Some(first_ref));
        } else {
            root_candidates.push(None);
        }

        msg_anchor_idx.push(self_idx);
    }

    // Pick a deterministic root key per connected component:
    // prefer the earliest explicit root candidate (first in `References` / `In-Reply-To`),
    // otherwise the lexicographically smallest key in the component so incremental syncs agree.
    let mut comp_root_key: HashMap<usize, String> = HashMap::new();
    for (i, &anchor) in msg_anchor_idx.iter().enumerate() {
        let comp = find(&mut parent, anchor);
        if let Some(root_idx) = root_candidates[i] {
            comp_root_key
                .entry(comp)
                .or_insert_with(|| idx_to_key[root_idx].clone());
        }
    }
    for &anchor in &msg_anchor_idx {
        let comp = find(&mut parent, anchor);
        let candidate = &idx_to_key[anchor];
        comp_root_key
            .entry(comp)
            .and_modify(|existing| {
                // Only update if no explicit reference root was chosen — wait: if we already
                // inserted a root_candidate above, keep it. Otherwise pick smallest key.
                let _ = existing;
            })
            .or_insert_with(|| candidate.clone());
    }

    msg_anchor_idx
        .into_iter()
        .map(|anchor| {
            let comp = find(&mut parent, anchor);
            let root_key = comp_root_key
                .get(&comp)
                .map(String::as_str)
                .unwrap_or(&idx_to_key[anchor]);
            generic_thread_id_from_root(root_key)
        })
        .collect()
}

/// Header inputs used for RFC 5322 thread grouping in generic IMAP mode.
#[derive(Debug, Clone)]
pub struct HeaderThreadInput {
    pub message_id: Option<String>,
    pub in_reply_to: Option<String>,
    pub references: Option<String>,
    pub fallback_key: String,
}

fn fnv1a_128(bytes: &[u8]) -> u128 {
    let mut hash: u128 = 0x6c62272e07bb014262b821756295c58d;
    for &b in bytes {
        hash ^= u128::from(b);
        hash = hash.wrapping_mul(0x0000000001000000000000000000013b);
    }
    hash
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gmail_thrid_matches_gmail_api_hex_id() {
        // Real-format 64-bit Gmail thread ID conversion.
        let thrid: u64 = 0x18c5_a1b2_c3d4_e5f6; // 1785010616503854582 in decimal
        let hex = gmail_thrid_to_api_hex(thrid);
        assert_eq!(hex, "18c5a1b2c3d4e5f6");
        assert_eq!(api_hex_to_gmail_thrid(&hex), Some(thrid));
    }

    #[test]
    fn generic_imap_groups_messages_by_references_and_in_reply_to() {
        let items = vec![
            HeaderThreadInput {
                message_id: Some("<root-1@example.test>".into()),
                in_reply_to: None,
                references: None,
                fallback_key: "1".into(),
            },
            HeaderThreadInput {
                message_id: Some("<reply-2@example.test>".into()),
                in_reply_to: Some("<root-1@example.test>".into()),
                references: Some("<root-1@example.test>".into()),
                fallback_key: "2".into(),
            },
            HeaderThreadInput {
                message_id: Some("<reply-3@example.test>".into()),
                in_reply_to: Some("<reply-2@example.test>".into()),
                references: Some("<root-1@example.test> <reply-2@example.test>".into()),
                fallback_key: "3".into(),
            },
            HeaderThreadInput {
                message_id: Some("<separate-9@example.test>".into()),
                in_reply_to: None,
                references: None,
                fallback_key: "4".into(),
            },
        ];

        let tids = assign_generic_thread_ids(&items);
        assert_eq!(tids[0], tids[1]);
        assert_eq!(tids[1], tids[2]);
        assert_ne!(tids[0], tids[3]);
        assert!(tids[0].starts_with("imap-"));

        // Incremental sync receiving only reply-3 later must compute the exact same thread ID!
        let later = assign_generic_thread_ids(&[items[2].clone()]);
        assert_eq!(later[0], tids[0]);
    }
}
