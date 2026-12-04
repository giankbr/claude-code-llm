const COMMANDS: &[&str] = &[
    "browser_open",
    "browser_ensure",
    "browser_navigate",
    "browser_shot",
    "browser_desktop",
    "browser_eval",
    "browser_place",
    "browser_hide_all",
    "browser_go",
    "browser_close",
];

fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)))
        .expect("failed to run the tauri build script")
}
