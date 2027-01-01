//! Dynamic WinTab API binding. Each polling thread keeps the library alive
//! for the lifetime of the context.
use windows::Win32::Foundation::HWND;
use wintab_lite::{cast_void, AXIS, DVC, HCTX, INT, LOGCONTEXT, LPVOID, WTI};

// Function pointer types for WinTab API
type WTInfoFn = unsafe extern "C" fn(WTI, u32, LPVOID) -> u32;
type WTOpenFn = unsafe extern "C" fn(HWND, *mut LOGCONTEXT, i32) -> *mut HCTX;
type WTCloseFn = unsafe extern "C" fn(*mut HCTX) -> i32;
type WTPacketsGetFn = unsafe extern "C" fn(*mut HCTX, INT, LPVOID) -> INT;
type WTEnableFn = unsafe extern "C" fn(*mut HCTX, i32) -> i32;
type WTOverlapFn = unsafe extern "C" fn(*mut HCTX, i32) -> i32;

#[allow(clippy::type_complexity)]
pub(super) fn load_wintab_functions() -> Result<
    (
        libloading::Library,
        WTInfoFn,
        WTOpenFn,
        WTCloseFn,
        WTPacketsGetFn,
        WTEnableFn,
        WTOverlapFn,
    ),
    String,
> {
    let lib = unsafe { libloading::Library::new("Wintab32.dll") }
        .map_err(|e| format!("Failed to load Wintab32.dll: {}", e))?;

    let wt_info: WTInfoFn = unsafe {
        match lib.get::<WTInfoFn>(b"WTInfoA") {
            Ok(f) => *f,
            Err(e) => return Err(format!("Failed to get WTInfoA: {}", e)),
        }
    };

    let wt_open: WTOpenFn = unsafe {
        match lib.get::<WTOpenFn>(b"WTOpenA") {
            Ok(f) => *f,
            Err(e) => return Err(format!("Failed to get WTOpenA: {}", e)),
        }
    };

    let wt_close: WTCloseFn = unsafe {
        match lib.get::<WTCloseFn>(b"WTClose") {
            Ok(f) => *f,
            Err(e) => return Err(format!("Failed to get WTClose: {}", e)),
        }
    };

    let wt_packets_get: WTPacketsGetFn = unsafe {
        match lib.get::<WTPacketsGetFn>(b"WTPacketsGet") {
            Ok(f) => *f,
            Err(e) => return Err(format!("Failed to get WTPacketsGet: {}", e)),
        }
    };

    let wt_enable: WTEnableFn = unsafe {
        match lib.get::<WTEnableFn>(b"WTEnable") {
            Ok(f) => *f,
            Err(e) => return Err(format!("Failed to get WTEnable: {}", e)),
        }
    };

    let wt_overlap: WTOverlapFn = unsafe {
        match lib.get::<WTOverlapFn>(b"WTOverlap") {
            Ok(f) => *f,
            Err(e) => return Err(format!("Failed to get WTOverlap: {}", e)),
        }
    };

    Ok((
        lib,
        wt_info,
        wt_open,
        wt_close,
        wt_packets_get,
        wt_enable,
        wt_overlap,
    ))
}

pub(super) fn query_device_info(
    wt_info: WTInfoFn,
    strict_pressure: bool,
) -> Option<(String, (i32, i32), bool)> {
    let mut device_name = wintab_lite::CString40::default();
    let name_result = unsafe { wt_info(WTI::DEVICES, DVC::NAME as u32, cast_void!(device_name)) };

    if name_result == 0 {
        return None;
    }

    let mut pressure_axis = AXIS::default();
    let pressure_result = unsafe {
        wt_info(
            WTI::DEVICES,
            DVC::NPRESSURE as u32,
            cast_void!(pressure_axis),
        )
    };

    let pressure_range = if pressure_result > 0 {
        (pressure_axis.axMin, pressure_axis.axMax)
    } else if strict_pressure {
        return None;
    } else {
        (0, 1024)
    };

    // Tilt support detection: assume true for Wacom devices
    // (DVC::TILTX constant not available in wintab_lite, but most Wacom tablets support it)
    let supports_tilt = true;

    Some((device_name.to_string(), pressure_range, supports_tilt))
}

#[cfg(test)]
mod tests {
    use super::*;
    unsafe extern "C" fn missing_pressure(_category: WTI, index: u32, _out: LPVOID) -> u32 {
        u32::from(index == DVC::NAME as u32)
    }

    #[test]
    fn native_does_not_guess_a_missing_pressure_axis() {
        assert!(query_device_info(missing_pressure, true).is_none());
        assert_eq!(
            query_device_info(missing_pressure, false).unwrap().1,
            (0, 1024)
        );
    }
}
