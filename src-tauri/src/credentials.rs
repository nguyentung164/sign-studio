use anyhow::{Context, Result};
use keyring::{Entry, Error};
use std::sync::Mutex;
use zeroize::Zeroizing;

const SERVICE: &str = "com.nqt.signstudio";
static ACCESS: Mutex<()> = Mutex::new(());

pub fn read(id: &str) -> Result<Option<Zeroizing<Vec<u8>>>> {
    let _guard = ACCESS.lock().unwrap();
    let entry = Entry::new(SERVICE, id)?;
    match entry.get_secret() {
        Ok(secret) => Ok(Some(Zeroizing::new(secret))),
        Err(Error::NoEntry) => Ok(None),
        Err(error) => {
            Err(error).context("Cannot read the system credential store. Unlock it and retry")
        }
    }
}

pub fn write(id: &str, secret: &[u8]) -> Result<()> {
    let _guard = ACCESS.lock().unwrap();
    Entry::new(SERVICE, id)?
        .set_secret(secret)
        .context("Cannot save to the system credential store. Unlock it and retry")
}

pub fn remove(id: &str) -> Result<()> {
    let _guard = ACCESS.lock().unwrap();
    match Entry::new(SERVICE, id)?.delete_credential() {
        Ok(()) | Err(Error::NoEntry) => Ok(()),
        Err(error) => Err(error).context("Cannot remove the system credential"),
    }
}

pub fn p12_id(cert_id: &str) -> String {
    format!("p12:{cert_id}")
}

#[cfg(all(test, any(target_os = "macos", windows)))]
#[test]
#[ignore = "Uses the system credential store with a disposable test entry"]
fn native_credential_store_round_trip() -> Result<()> {
    let id = format!("test-round-trip:{}", uuid::Uuid::new_v4());
    // An RSA-4096 PKCS#8 key is about 2.4 KB; Windows caps one credential at 2560 bytes.
    let sample = [0xA5u8; 2400];
    write(&id, &sample)?;
    let result = read(&id);
    remove(&id)?;
    assert_eq!(result?.as_deref().map(Vec::as_slice), Some(sample.as_slice()));
    assert!(read(&id)?.is_none());
    Ok(())
}
