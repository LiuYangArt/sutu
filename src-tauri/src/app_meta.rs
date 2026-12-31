pub const APP_DISPLAY_NAME: &str = "Sutu";
pub const APP_DISPLAY_NAME_ZH: &str = "速涂";
pub const APP_IDENTIFIER: &str = "com.sutu";
pub const APP_CONFIG_DIR_NAME: &str = "com.sutu";
pub const APP_STORAGE_PREFIX: &str = "sutu";
pub const APP_ORA_NAMESPACE: &str = "sutu";
pub const APP_ORA_LEGACY_NAMESPACE: &str = "paintboard";
pub const APP_LOG_TARGET: &str = "sutu";

pub fn data_root() -> Option<std::path::PathBuf> {
    #[cfg(feature = "phase0-probe")]
    {
        std::env::var_os("SUTU_TEST_DATA_DIR").map(std::path::PathBuf::from)
    }
    #[cfg(not(feature = "phase0-probe"))]
    {
        dirs::data_dir()
    }
}
