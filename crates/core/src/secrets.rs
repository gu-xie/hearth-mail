use std::collections::HashMap;
use std::sync::Mutex;

use crate::error::{HearthError, Result};
use crate::traits::SecretStore;

pub const KEYCHAIN_SERVICE_NAME: &str = "com.hearthmail.app";

/// Synthetic in-memory `SecretStore` for unit tests and offline development.
#[derive(Debug, Default)]
pub struct InMemorySecretStore {
    entries: Mutex<HashMap<String, String>>,
}

impl InMemorySecretStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Item keys currently stored, sorted (tests use this to prove nothing was left behind).
    pub fn item_keys(&self) -> Vec<String> {
        let mut keys: Vec<String> = self
            .entries
            .lock()
            .map(|guard| guard.keys().cloned().collect())
            .unwrap_or_default();
        keys.sort();
        keys
    }
}

impl SecretStore for InMemorySecretStore {
    fn get_secret(&self, item_key: &str) -> Result<Option<String>> {
        let guard = self
            .entries
            .lock()
            .map_err(|_| HearthError::SecretStore("secret store lock poisoned".to_string()))?;
        Ok(guard.get(item_key).cloned())
    }

    fn set_secret(&self, item_key: &str, value: &str) -> Result<()> {
        if item_key.trim().is_empty() {
            return Err(HearthError::SecretStore(
                "secret item key cannot be empty".to_string(),
            ));
        }
        let mut guard = self
            .entries
            .lock()
            .map_err(|_| HearthError::SecretStore("secret store lock poisoned".to_string()))?;
        guard.insert(item_key.to_string(), value.to_string());
        Ok(())
    }

    fn delete_secret(&self, item_key: &str) -> Result<()> {
        let mut guard = self
            .entries
            .lock()
            .map_err(|_| HearthError::SecretStore("secret store lock poisoned".to_string()))?;
        guard.remove(item_key);
        Ok(())
    }
}

/// macOS Keychain implementation of `SecretStore`.
#[cfg(target_os = "macos")]
#[derive(Debug, Clone)]
pub struct KeychainSecretStore {
    service: String,
}

#[cfg(target_os = "macos")]
impl KeychainSecretStore {
    pub fn new(service: impl Into<String>) -> Self {
        Self {
            service: service.into(),
        }
    }
}

#[cfg(target_os = "macos")]
impl Default for KeychainSecretStore {
    fn default() -> Self {
        Self::new(KEYCHAIN_SERVICE_NAME)
    }
}

#[cfg(target_os = "macos")]
impl SecretStore for KeychainSecretStore {
    fn get_secret(&self, item_key: &str) -> Result<Option<String>> {
        use security_framework::passwords::get_generic_password;

        match get_generic_password(&self.service, item_key) {
            Ok(bytes) => {
                let s = String::from_utf8(bytes).map_err(|e| {
                    HearthError::SecretStore(format!("keychain entry is not UTF-8: {e}"))
                })?;
                Ok(Some(s))
            }
            Err(err) if err.code() == -25300 => Ok(None), // errSecItemNotFound
            Err(err) => Err(HearthError::SecretStore(format!(
                "keychain get failed for '{item_key}': {err}"
            ))),
        }
    }

    fn set_secret(&self, item_key: &str, value: &str) -> Result<()> {
        use security_framework::passwords::set_generic_password;

        if item_key.trim().is_empty() {
            return Err(HearthError::SecretStore(
                "secret item key cannot be empty".to_string(),
            ));
        }
        set_generic_password(&self.service, item_key, value.as_bytes()).map_err(|err| {
            HearthError::SecretStore(format!("keychain set failed for '{item_key}': {err}"))
        })
    }

    fn delete_secret(&self, item_key: &str) -> Result<()> {
        use security_framework::passwords::delete_generic_password;

        match delete_generic_password(&self.service, item_key) {
            Ok(()) => Ok(()),
            Err(err) if err.code() == -25300 => Ok(()),
            Err(err) => Err(HearthError::SecretStore(format!(
                "keychain delete failed for '{item_key}': {err}"
            ))),
        }
    }
}

/// Non-macOS placeholder until Windows Credential Manager support is added.
#[cfg(not(target_os = "macos"))]
#[derive(Debug, Default, Clone)]
pub struct KeychainSecretStore;

#[cfg(not(target_os = "macos"))]
impl SecretStore for KeychainSecretStore {
    fn get_secret(&self, _item_key: &str) -> Result<Option<String>> {
        Err(HearthError::Unsupported(
            "OS credential store not yet implemented on this platform".to_string(),
        ))
    }

    fn set_secret(&self, _item_key: &str, _value: &str) -> Result<()> {
        Err(HearthError::Unsupported(
            "OS credential store not yet implemented on this platform".to_string(),
        ))
    }

    fn delete_secret(&self, _item_key: &str) -> Result<()> {
        Err(HearthError::Unsupported(
            "OS credential store not yet implemented on this platform".to_string(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn in_memory_secret_store_crud_works() {
        let store = InMemorySecretStore::new();
        assert!(!store.has_secret("hearth.jev").unwrap());
        assert_eq!(store.get_secret("hearth.jev").unwrap(), None);

        store.set_secret("hearth.jev", "synthetic-test-token").unwrap();
        assert!(store.has_secret("hearth.jev").unwrap());
        assert_eq!(
            store.get_secret("hearth.jev").unwrap().as_deref(),
            Some("synthetic-test-token")
        );

        store.delete_secret("hearth.jev").unwrap();
        assert!(!store.has_secret("hearth.jev").unwrap());
    }
}
