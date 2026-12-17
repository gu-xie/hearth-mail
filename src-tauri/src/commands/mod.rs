use chrono::{DateTime, Utc};

use hearth_core::{HearthError, MailProvider, MailProviderKind, NetworkLogEntry};
use hearth_mail_gmail::GmailProvider;
use hearth_mail_imap::ImapProvider;
use hearth_mail_outlook::OutlookProvider;

use crate::events::NetworkLoggedEvent;
use crate::state::AppState;
use crate::storage;

mod accounts;
mod calendar;
mod classify;
mod contacts;
mod drafts;
mod sending;
mod settings;
mod spaces;
mod sweep;
mod sync;
mod threads;
mod types;

pub use accounts::*;
pub use calendar::*;
pub use classify::*;
pub use contacts::*;
pub use drafts::*;
pub use sending::*;
pub use settings::*;
pub use spaces::*;
pub use sweep::*;
pub use sync::*;
pub use threads::*;
pub use types::*;

pub(super) fn err_str(e: HearthError) -> String {
    e.to_string()
}

pub fn provider_for_kind(kind: MailProviderKind) -> Box<dyn MailProvider> {
    match kind {
        MailProviderKind::Gmail => Box::new(GmailProvider::new()),
        MailProviderKind::Imap => Box::new(ImapProvider::new()),
        MailProviderKind::Outlook => Box::new(OutlookProvider::new()),
    }
}

pub(crate) fn emit_new_network_logs(
    state: &AppState,
    sink: &dyn HearthEventSink,
    since: DateTime<Utc>,
) -> Vec<NetworkLogEntry> {
    match storage::list_network_log_after(&state.db, since) {
        Ok(entries) => {
            for entry in &entries {
                sink.emit_network_logged(NetworkLoggedEvent {
                    entry: entry.clone(),
                });
            }
            entries
        }
        Err(_) => Vec::new(),
    }
}


#[cfg(test)]
mod tests;
