//! Sutu application entry point

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // A portable candidate must never inherit paths from a production or test profile.
    #[cfg(windows)]
    if sutu_lib::app_meta::APP_IDENTIFIER == "com.sutu.tauricandidate"
        && (sutu_lib::app_meta::APP_CONFIG_DIR_NAME != "com.sutu.tauricandidate"
            || sutu_lib::app_meta::APP_STORAGE_PREFIX != "sutu-tauricandidate"
            || cfg!(feature = "phase0-probe")
            || [
                "SUTU_WORKSPACE_DB_PATH",
                "SUTU_TEST_DATA_DIR",
                "PAINTBOARD_TEST_DATA_DIR",
                "WEBVIEW2_USER_DATA_FOLDER",
                "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
            ]
            .iter()
            .any(|name| std::env::var_os(name).is_some()))
    {
        std::process::exit(78);
    }
    sutu_lib::run();
}
