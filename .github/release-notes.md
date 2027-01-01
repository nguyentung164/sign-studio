### Downloads

| Platform | Installer |
| --- | --- |
| macOS Apple Silicon | `*_aarch64.dmg` |
| macOS Intel | `*_x64.dmg` |
| Windows x64 | `.exe` or `.msi` |
| Linux x64 | `.AppImage`, `.deb` for Debian/Ubuntu or `.rpm` for RPM-based distributions |

Linux device connections require `usbmuxd`. macOS builds are ad-hoc signed and have no Apple notarization. Windows installers have no Authenticode signature.

### SignStudio 1.0.6

- macOS: the whole app is now ad-hoc signed on both Apple Silicon and Intel. In earlier releases the Apple Silicon signature was incomplete and the Intel app was unsigned. macOS still asks you to allow the app in **System Settings → Privacy & Security** the first time you open it.

### SignStudio 1.0.5

- Follow three steps to choose an IPA, select your devices, and install. SignStudio checks device readiness, the iOS version, and available signing profiles. Advanced IPA editing stays under **Advanced**.
- Install an eligible IPA using its existing signature, import signing files, or set up signing using an App Store Connect Team Key. Signing credentials are stored using the system credential store.
- See transfer progress for each device and retry individual failures. Review conflicts and confirm before removing an existing app. Temporary installation files are cleaned up automatically.
- Get Windows connection and trust prompts where you select devices. Import a runtime framework from a local framework bundle or ZIP file.
- Tabs now appear in this order: Sign & Install, Devices, Certificates, and GitHub.

### SignStudio 1.0.4

- Windows 11: the frameless window has rounded corners, a native shadow, and a thin border again.
- Linux: the window has rounded corners and a subtle border. Corners square off when maximized. Requires a compositing desktop such as GNOME or KDE.

### SignStudio 1.0.3

- The tab row and window controls now share one line. Drag the empty space beside the tabs to move the window.
- macOS uses the native red, yellow, and green controls. On Windows and Linux, the controls in the top-right corner minimize, maximize, restore, and close the window.

### SignStudio 1.0.2

- The redesigned update dialog shows the current and next versions, release notes, download progress, and signature verification.
- Automatic checks and downloads run in the background. Choose **Install & restart** when ready. SignStudio waits for active IPA signing and installation jobs to finish.
- Retry a failed download or skip a version. A manual update check can find a skipped version again.

### SignStudio 1.0.1

- New: silent in-app updates. SignStudio checks GitHub Releases in the background, downloads signed updates (verified with the updater public key) and offers a one-click restart. It never restarts during a signing or install job. Toggle it in **Settings → App Updates**.
- Users on 1.0.0 need to install 1.0.1 manually once; later versions update in-app.

### SignStudio 1.0

- Inspect, sign, export and install iOS IPA files with your signing credentials.
- Manage provisioning profiles, presets and multi-device install queues.
- Track device upload progress and recover from stalled AFC transfers on macOS.
- Use SignStudio in English or Vietnamese.

Compare installer hashes with `SHA256SUMS.txt`. See `LICENSE.txt` and `THIRD-PARTY-NOTICES.md` for licensing.
