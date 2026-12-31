use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InputSourceV3 {
    WinTab,
    PointerEvent,
    MacNative,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InputPhaseV3 {
    Hover,
    Down,
    Move,
    Up,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NativeTabletDebugCoordsV3 {
    pub raw_x: i32,
    pub raw_y: i32,
    pub screen_x_px: f32,
    pub screen_y_px: f32,
    pub client_x_physical_px: f32,
    pub client_y_physical_px: f32,
    pub client_x_css_px: f32,
    pub client_y_css_px: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_origin_screen_x_px: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_origin_screen_y_px: Option<f32>,
    pub client_width_physical_px: f32,
    pub client_height_physical_px: f32,
    pub dpi: u32,
    pub sys_org_x: i32,
    pub sys_org_y: i32,
    pub sys_ext_x: i32,
    pub sys_ext_y: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NativeTabletEventV3 {
    pub seq: u64,
    pub stroke_id: u64,
    pub pointer_id: u32,
    pub device_id: String,
    pub source: InputSourceV3,
    pub phase: InputPhaseV3,
    pub x_px: f32,
    pub y_px: f32,
    pub pressure_0_1: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_pressure: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_pressure_max: Option<u32>,
    pub tilt_x_deg: f32,
    pub tilt_y_deg: f32,
    pub rotation_deg: f32,
    pub host_time_us: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_time_us: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub driver_time_us: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub debug_coords: Option<NativeTabletDebugCoordsV3>,
}

pub fn clamp_pressure_0_1(value: f32) -> f32 {
    if !value.is_finite() {
        return 0.0;
    }
    value.clamp(0.0, 1.0)
}

pub fn clamp_tilt_deg(value: f32) -> f32 {
    if !value.is_finite() {
        return 0.0;
    }
    value.clamp(-90.0, 90.0)
}

pub fn normalize_rotation_deg(value: f32) -> f32 {
    if !value.is_finite() {
        return 0.0;
    }
    value.rem_euclid(360.0)
}
