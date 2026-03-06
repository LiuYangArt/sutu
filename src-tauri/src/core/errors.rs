use thiserror::Error;

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),

    #[error("File format error: {0}")]
    FileFormat(String),

    #[error("Asset parse error: {0}")]
    AssetParse(String),

    #[error("Invalid input: {0}")]
    InvalidInput(String),
}

impl From<crate::file::FileError> for CoreError {
    fn from(value: crate::file::FileError) -> Self {
        Self::FileFormat(value.to_string())
    }
}

impl From<sutu_core_formats::CoreError> for CoreError {
    fn from(value: sutu_core_formats::CoreError) -> Self {
        match value.code() {
            "invalid_input" => Self::InvalidInput(value.message().to_string()),
            "runtime_unavailable" => Self::Io(std::io::Error::new(
                std::io::ErrorKind::Unsupported,
                value.message().to_string(),
            )),
            _ => Self::FileFormat(value.to_string()),
        }
    }
}
