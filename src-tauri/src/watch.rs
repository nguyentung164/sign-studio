//! Reports devices the moment the Apple service sees them, and follows them until they are trusted.
use crate::devices::{query_lockdown_info, Step};
use crate::models::DeviceInfo;
use futures_util::StreamExt;
use idevice::usbmuxd::{Connection, UsbmuxdAddr, UsbmuxdConnection, UsbmuxdDevice, UsbmuxdListenEvent};
use serde::Serialize;
use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

const EVENT: &str = "signstudio:device";

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum DeviceEvent {
    Found { udid: String, connection: String },
    Step { udid: String, step: Step },
    Ready { device: DeviceInfo },
    Removed { udid: String },
    Service { available: bool },
}

pub fn connection_name(connection: &Connection) -> String {
    match connection {
        Connection::Usb => "USB".into(),
        Connection::Network(_) => "Wi-Fi".into(),
        Connection::Unknown(name) => name.clone(),
    }
}

/// One device can be reachable over USB and Wi-Fi at once. It is gone when its last link is.
#[derive(Default)]
struct Links(HashMap<u64, (String, String)>);

impl Links {
    fn attach(&mut self, id: u64, udid: &str, connection: String) -> bool {
        let known = self.0.values().any(|(other, _)| other == udid);
        self.0.insert(id, (udid.to_owned(), connection));
        !known
    }

    /// Returns the device and whether another link to it remains.
    fn detach(&mut self, id: u64) -> Option<(String, bool)> {
        let (udid, _) = self.0.remove(&id)?;
        let remains = self.0.values().any(|(other, _)| *other == udid);
        Some((udid, remains))
    }

    fn label(&self, udid: &str) -> String {
        let names: BTreeSet<_> = self.0.values().filter(|(other, _)| other == udid).map(|(_, name)| name.as_str()).collect();
        names.into_iter().collect::<Vec<_>>().join(" + ")
    }
}

#[derive(Default)]
struct State {
    links: Links,
    known: HashMap<String, DeviceInfo>,
    tasks: HashMap<String, tauri::async_runtime::JoinHandle<()>>,
}

pub fn start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut available = None;
        loop {
            let state = Arc::new(Mutex::new(State::default()));
            let listening = listen(&app, &state, &mut available).await;
            // The service stopped or is missing. Forget its devices and wait for it to return.
            let mut lost = std::mem::take(&mut *state.lock().unwrap());
            lost.tasks.drain().for_each(|(_, task)| task.abort());
            let udids: BTreeSet<_> = lost.links.0.into_values().map(|(udid, _)| udid).collect();
            for udid in udids {
                let _ = app.emit(EVENT, DeviceEvent::Removed { udid });
            }
            if listening.is_err() && available != Some(false) {
                available = Some(false);
                let _ = app.emit(EVENT, DeviceEvent::Service { available: false });
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    });
}

async fn listen(app: &AppHandle, state: &Arc<Mutex<State>>, available: &mut Option<bool>) -> anyhow::Result<()> {
    let mut connection = tokio::time::timeout(Duration::from_secs(5), UsbmuxdConnection::default()).await??;
    let mut events = connection.listen().await?;
    if *available != Some(true) {
        *available = Some(true);
        let _ = app.emit(EVENT, DeviceEvent::Service { available: true });
    }
    while let Some(event) = events.next().await {
        match event? {
            UsbmuxdListenEvent::Connected(device) => {
                let connection = connection_name(&device.connection_type);
                let udid = device.udid.clone();
                let mut current = state.lock().unwrap();
                if current.links.attach(u64::from(device.device_id), &udid, connection.clone()) {
                    let _ = app.emit(EVENT, DeviceEvent::Found { udid: udid.clone(), connection });
                }
                let task = tauri::async_runtime::spawn(identify(app.clone(), state.clone(), device));
                if let Some(previous) = current.tasks.insert(udid, task) {
                    previous.abort();
                }
            }
            UsbmuxdListenEvent::Disconnected(id) => {
                let mut current = state.lock().unwrap();
                let Some((udid, remains)) = current.links.detach(id) else { continue };
                if remains {
                    let label = current.links.label(&udid);
                    if let Some(device) = current.known.get_mut(&udid) {
                        device.connection = label;
                        let _ = app.emit(EVENT, DeviceEvent::Ready { device: device.clone() });
                    }
                    continue;
                }
                current.known.remove(&udid);
                if let Some(task) = current.tasks.remove(&udid) {
                    task.abort();
                }
                let _ = app.emit(EVENT, DeviceEvent::Removed { udid });
            }
        }
    }
    anyhow::bail!("The Apple device service closed the connection")
}

/// Reads the device, then keeps checking until the user unlocks it and trusts this computer.
async fn identify(app: AppHandle, state: Arc<Mutex<State>>, device: UsbmuxdDevice) {
    let udid = device.udid.clone();
    let over_usb = matches!(device.connection_type, Connection::Usb);
    let provider = device.to_provider(UsbmuxdAddr::default(), "SignStudio");
    let mut first = true;
    loop {
        let step = |step| {
            if first {
                let _ = app.emit(EVENT, DeviceEvent::Step { udid: udid.clone(), step });
            }
        };
        let (name, model, ios_version, paired, free_bytes) = tokio::time::timeout(Duration::from_secs(4), query_lockdown_info(&provider, &step))
            .await.unwrap_or_else(|_| ("iOS Device".into(), String::new(), String::new(), false, None));
        {
            let mut current = state.lock().unwrap();
            let info = DeviceInfo {
                udid: udid.clone(), name, model, ios_version, connection: current.links.label(&udid),
                transport: "usbmuxd".into(), battery_level: None, paired, free_bytes,
            };
            let changed = current.known.get(&udid).is_none_or(|old| {
                (&old.name, &old.ios_version, old.paired, &old.connection) != (&info.name, &info.ios_version, info.paired, &info.connection)
            });
            // A sleeping Wi-Fi link must not hide a device that already answered over USB.
            let keeps_better = !over_usb && !paired && current.known.get(&udid).is_some_and(|old| old.paired);
            if changed && !keeps_better {
                let _ = app.emit(EVENT, DeviceEvent::Ready { device: info.clone() });
                current.known.insert(udid.clone(), info);
            }
        }
        if paired {
            return;
        }
        first = false;
        tokio::time::sleep(Duration::from_secs(if over_usb { 2 } else { 15 })).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_device_is_removed_only_with_its_last_link() {
        let mut links = Links::default();
        assert!(links.attach(1, "pad", "USB".into()));
        assert!(!links.attach(2, "pad", "Wi-Fi".into()));
        assert!(links.attach(3, "phone", "USB".into()));
        assert_eq!(links.label("pad"), "USB + Wi-Fi");
        assert_eq!(links.detach(1), Some(("pad".into(), true)));
        assert_eq!(links.label("pad"), "Wi-Fi");
        assert_eq!(links.detach(2), Some(("pad".into(), false)));
        assert_eq!(links.detach(2), None);
        assert_eq!(links.label("phone"), "USB");
    }

    #[test]
    fn events_use_the_frontend_schema() {
        let found = DeviceEvent::Found { udid: "pad".into(), connection: "USB".into() };
        assert_eq!(serde_json::to_value(found).unwrap(), serde_json::json!({"kind": "found", "udid": "pad", "connection": "USB"}));
        let step = DeviceEvent::Step { udid: "pad".into(), step: Step::Trust };
        assert_eq!(serde_json::to_value(step).unwrap(), serde_json::json!({"kind": "step", "udid": "pad", "step": "trust"}));
    }

    #[tokio::test]
    #[ignore = "Needs a connected, trusted device"]
    async fn a_connected_device_is_announced_and_read_quickly() {
        let started = std::time::Instant::now();
        let mut connection = UsbmuxdConnection::default().await.unwrap();
        let mut events = connection.listen().await.unwrap();
        let device = loop {
            if let UsbmuxdListenEvent::Connected(device) = tokio::time::timeout(Duration::from_secs(5), events.next()).await.expect("no device").unwrap().unwrap() {
                break device;
            }
        };
        println!("TIMING announced after {:?}", started.elapsed());
        let steps = Mutex::new(Vec::new());
        let provider = device.to_provider(UsbmuxdAddr::default(), "SignStudio");
        let info = query_lockdown_info(&provider, &|step| steps.lock().unwrap().push((step, started.elapsed()))).await;
        println!("TIMING steps {:?}, ready after {:?}, paired {}", steps.lock().unwrap(), started.elapsed(), info.3);
    }
}
