use serde::Serialize;
use sutu_core_formats::{
    detect_project_format as detect_project_format_shared,
    load_project_core_from_bytes as load_project_core_from_bytes_shared,
    save_project_core_to_bytes as save_project_core_to_bytes_shared, FileFormat, ProjectDataCore,
};
use wasm_bindgen::prelude::*;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct WasmFormatError {
    code: String,
    message: String,
}

fn to_js_error(code: &str, message: impl Into<String>) -> JsValue {
    serde_wasm_bindgen::to_value(&WasmFormatError {
        code: code.to_string(),
        message: message.into(),
    })
    .unwrap_or_else(|_| JsValue::from_str("Failed to serialize wasm format error"))
}

fn parse_file_format(value: &str) -> Result<FileFormat, JsValue> {
    FileFormat::from_extension(value).ok_or_else(|| {
        to_js_error(
            "invalid_input",
            format!("Unsupported project format for wasm export: {value}"),
        )
    })
}

fn parse_project(value: JsValue) -> Result<ProjectDataCore, JsValue> {
    serde_wasm_bindgen::from_value(value).map_err(|err| {
        to_js_error(
            "invalid_input",
            format!("Invalid project payload for wasm format bridge: {err}"),
        )
    })
}

fn map_core_error(error: sutu_core_formats::CoreError) -> JsValue {
    to_js_error(error.code(), error.message())
}

#[wasm_bindgen]
pub fn detect_project_format(
    data: &[u8],
    file_name_hint: Option<String>,
) -> Result<String, JsValue> {
    detect_project_format_shared(data, file_name_hint.as_deref())
        .map(|format| format.extension().to_string())
        .map_err(map_core_error)
}

#[wasm_bindgen]
pub fn load_project_core_from_bytes(
    data: &[u8],
    file_name_hint: Option<String>,
) -> Result<JsValue, JsValue> {
    let project = load_project_core_from_bytes_shared(data, file_name_hint.as_deref())
        .map_err(map_core_error)?;
    serde_wasm_bindgen::to_value(&project).map_err(|err| {
        to_js_error(
            "runtime_unavailable",
            format!("Failed to serialize wasm project payload: {err}"),
        )
    })
}

#[wasm_bindgen]
pub fn save_project_core_to_bytes(format: String, project: JsValue) -> Result<Vec<u8>, JsValue> {
    let format = parse_file_format(&format)?;
    let project = parse_project(project)?;
    save_project_core_to_bytes_shared(format, &project).map_err(map_core_error)
}
