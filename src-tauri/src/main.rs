// A console window only helps while running `tauri dev`.
#![cfg_attr(not(all(debug_assertions, dev)), windows_subsystem = "windows")]

fn main() {
    sign_studio_lib::run()
}
