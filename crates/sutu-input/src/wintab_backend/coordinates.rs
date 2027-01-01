//! Legacy client/CSS coordinate conversion and HWND geometry lookup.
//! Native capture uses physical desktop coordinates instead.
#[cfg(windows)]
use windows::Win32::{
    Foundation::{GetLastError, SetLastError, HWND, POINT, WIN32_ERROR},
    Graphics::Gdi::MapWindowPoints,
};

#[cfg(target_os = "windows")]
fn map_window_points_checked(
    hwnd_from: HWND,
    hwnd_to: HWND,
    points: &mut [POINT],
) -> Result<(), String> {
    unsafe {
        SetLastError(WIN32_ERROR(0));
    }
    let result = unsafe { MapWindowPoints(hwnd_from, hwnd_to, points) };
    if result == 0 {
        let last_error = unsafe { GetLastError() };
        if last_error.0 != 0 {
            return Err(format!(
                "MapWindowPoints({}, {}) failed with {}",
                hwnd_from.0, hwnd_to.0, last_error.0
            ));
        }
    }
    Ok(())
}

#[cfg(target_os = "windows")]
pub(super) fn map_wintab_screen_to_client_px(
    hwnd: HWND,
    screen_x_px: f32,
    screen_y_px: f32,
) -> Result<(f32, f32), String> {
    let mut point = [POINT {
        x: screen_x_px.round() as i32,
        y: screen_y_px.round() as i32,
    }];
    map_window_points_checked(HWND(0), hwnd, &mut point)?;
    Ok((point[0].x as f32, point[0].y as f32))
}

#[cfg(target_os = "windows")]
pub(super) fn resolve_client_origin_screen_px(hwnd: HWND) -> Result<(i32, i32), String> {
    let mut point = [POINT { x: 0, y: 0 }];
    map_window_points_checked(hwnd, HWND(0), &mut point)?;
    Ok((point[0].x, point[0].y))
}

#[cfg(any(target_os = "windows", test))]
pub(super) fn normalize_wintab_client_px_to_css_client_px(
    client_x_physical_px: f32,
    client_y_physical_px: f32,
    dpi: u32,
) -> (f32, f32) {
    let scale = ((dpi.max(1) as f32) / 96.0).max(0.0001);
    (client_x_physical_px / scale, client_y_physical_px / scale)
}
