//! Safe Rust wrappers around Windows DWM borderless window styling (`dwmapi`).
//!
//! All `unsafe` Win32 FFI calls are confined to this module and exposed behind
//! documented, cross-platform-safe Rust functions.

#[cfg_attr(target_os = "linux", allow(dead_code))]
pub(crate) const DARK_BG_RGB: (u8, u8, u8) = (11, 13, 18); // #0b0d12

#[cfg(target_os = "windows")]
const DWMWA_USE_IMMERSIVE_DARK_MODE: u32 = 20;
#[cfg(target_os = "windows")]
const DWMWA_BORDER_COLOR: u32 = 34;
#[cfg(target_os = "windows")]
const DWMWA_CAPTION_COLOR: u32 = 35;
#[cfg(target_os = "windows")]
const DWMWA_COLOR_NONE: u32 = 0xFFFF_FFFE;

#[cfg(target_os = "windows")]
#[link(name = "dwmapi")]
extern "system" {
    fn DwmSetWindowAttribute(
        hwnd: *mut std::ffi::c_void,
        dw_attribute: u32,
        pv_attribute: *const std::ffi::c_void,
        cb_attribute: u32,
    ) -> i32;
}

#[cfg(target_os = "windows")]
const fn rgb_to_colorref(r: u8, g: u8, b: u8) -> u32 {
    (r as u32) | ((g as u32) << 8) | ((b as u32) << 16)
}

/// Suppresses the Windows 11 1px DWM outer window border (`DWMWA_BORDER_COLOR = DWMWA_COLOR_NONE`)
/// and syncs `DWMWA_CAPTION_COLOR` with SignStudio's dark canvas (`#0b0d12`) so even the 1-2px
/// DPI top non-client inset in `tao` blends seamlessly while preserving native rounded corners,
/// drop shadow, resizing, and Snap Layouts. Safely no-ops on Windows 10 and non-Windows platforms.
#[cfg(target_os = "windows")]
pub(crate) fn apply_windows_borderless_dwm(window: &tauri::WebviewWindow) {
    if let Ok(hwnd) = window.hwnd() {
        let immersive_dark_mode: u32 = 1;
        let color_none: u32 = DWMWA_COLOR_NONE;
        let caption_color = rgb_to_colorref(DARK_BG_RGB.0, DARK_BG_RGB.1, DARK_BG_RGB.2);
        // SAFETY: `hwnd.0` is a valid top-level HWND owned by `window` for the duration of this
        // call, and each attribute points to a stack-allocated `u32` (`COLORREF`) with exact size.
        unsafe {
            let _ = DwmSetWindowAttribute(
                hwnd.0,
                DWMWA_USE_IMMERSIVE_DARK_MODE,
                (&immersive_dark_mode as *const u32).cast::<std::ffi::c_void>(),
                std::mem::size_of::<u32>() as u32,
            );
            let _ = DwmSetWindowAttribute(
                hwnd.0,
                DWMWA_BORDER_COLOR,
                (&color_none as *const u32).cast::<std::ffi::c_void>(),
                std::mem::size_of::<u32>() as u32,
            );
            let _ = DwmSetWindowAttribute(
                hwnd.0,
                DWMWA_CAPTION_COLOR,
                (&caption_color as *const u32).cast::<std::ffi::c_void>(),
                std::mem::size_of::<u32>() as u32,
            );
        }
    }
}

#[cfg(not(target_os = "windows"))]
pub(crate) fn apply_windows_borderless_dwm(_window: &tauri::WebviewWindow) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_dwm_border_constants_match_win32_spec() {
        assert_eq!(DWMWA_BORDER_COLOR, 34);
        assert_eq!(DWMWA_CAPTION_COLOR, 35);
        assert_eq!(DWMWA_COLOR_NONE, 0xFFFF_FFFE);
        assert_eq!(
            rgb_to_colorref(DARK_BG_RGB.0, DARK_BG_RGB.1, DARK_BG_RGB.2),
            0x0012_0D0B
        );
    }
}
