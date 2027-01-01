# SignStudio — Cross-Platform iOS IPA Signer & Tweak Studio

Native **Tauri v2 + React 19 + Tailwind CSS v4 + Pure Rust** desktop studio for **macOS, Windows and Linux**.

## Download

Get installers from [GitHub Releases](https://github.com/nguyentung164/sign-studio/releases).

| Platform | Packages |
| --- | --- |
| macOS (Apple Silicon and Intel) | `.dmg` |
| Windows (x64) | `.exe`, `.msi` |
| Linux (x64) | `.deb`, `.rpm` |

On Linux, install and run `usbmuxd` for iOS device connections. The installer
requires WebKitGTK 4.1 for the desktop interface.

## Core Features
- **Guided Sign & Install**
  - Choose an IPA and the devices to install on. SignStudio checks compatibility and suggests an existing signature, matching signing files, or Apple setup.
  - Follow each device's transfer and installation status. Retry failed devices individually and review any existing app conflict before replacing it.
- **Push-Notification-Preserving Signing Engine:**
  - Pure-Rust `apple-codesign` engine for `.p12` + `.mobileprovision` (plus automatic macOS Keychain integration on macOS).
  - **Preserve Original Bundle ID (Push Mode)**: keeps `CFBundleIdentifier` intact while signing with your Explicit Ad Hoc Profile entitlements (`aps-environment: production`, `App Groups`, `Communication Notifications`, `Time-Sensitive`), enabling Apple APNs Push Notifications with a personal $99 Apple Developer account.
  - Supports **Certificate Sign & Install**, **Sign & Export IPA**, **Normal Install**, and **Ad-hoc Sign (Jailbreak/TrollStore)**.
- **Batch Queue & Multi-Device Sequential Installer:**
  - Queue N `.ipa` files × M target iOS devices (USB & Wi-Fi via pure-Rust `idevice` + `usbmuxd`, plus `xcrun devicectl` CoreDevice on macOS).
  - Configurable AFC upload chunk size (1–16 MB) and collapsible **Show/Hide live execution log drawer**.
- **IPA Inspector, Patcher & Tweak Injector:**
  - Auto-extracts real iOS App Icons (including Apple CgBI PNG un-crushing), checks Mach-O encryption, classifies `.appex` PlugIns (Notification Service/Content, Safari, Share, Widget).
  - Change App Display Name, Custom Bundle ID, Version, Min iOS, App Icon, File Sharing, Remove SupportedDevices / Watch App, Fix Keychain Groups.
  - Pure-Rust `.deb` / `.dylib` / `.framework` / `.zip` injector with Mach-O `LC_LOAD_DYLIB` patching and runtime hooking framework options (**ElleKit**, **Cydia Substrate**, **Substitute**, **Sideload Spoofer**).
- **GitHub IPA Builder:**
  - **Local Release Builder**: paste any GitHub release URL (e.g. `https://github.com/mumuisdog/ThreadsPulse/releases/tag/v1.38.0`), pick `.deb`/tweak assets + decrypted base IPA (local or URL), build & queue in 1 click.
  - **GitHub Actions Remote**: trigger `workflow_dispatch`, monitor runs, and download `.ipa` artifacts directly.
- **Automatic signing (App Store Connect API `.p8`):**
  - Connect a Team Key once. Each install reuses a matching profile or creates one for the app and devices. It registers devices and creates a certificate when needed. If another developer owns the Bundle ID, SignStudio adds your team ID to it.
  - Advanced: generate Explicit Bundle ID + Push + App Groups + Communication + Ad Hoc `.mobileprovision` directly from SignStudio without opening Apple Developer Portal.
- **Device Manager:**
  - Inspect connected USB/Wi-Fi devices, copy UDIDs, list or uninstall apps, and capture crash console logs (syslog).
- **Guided install:** Check the Bundle ID, signing identity, profile and target devices before packaging. Retry only failed installations for up to 30 minutes using the signed IPA. Replacing a conflicting app requires a separate confirmation for that device.
- **Signing setup:** Connect an App Store Connect Team Key once so installs can prepare the distribution identity and device profile automatically. Signing secrets use macOS Keychain, Windows Credential Manager, or a Secret Service provider on Linux.

## Development
```bash
pnpm install
pnpm tauri dev
```

## Build a production app
```bash
pnpm tauri build
```
Pushing a version tag such as `v1.0.0` builds the listed installers through
GitHub Actions and publishes them together after all platforms succeed.

## License

SignStudio is available under the [MIT License](LICENSE). See
[Third-party notices](THIRD-PARTY-NOTICES.md) for dependency licensing.
