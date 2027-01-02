//! Local Win32 small brush cursor: actual HCURSOR resource, independently
//! rendered by the OS. Larger/texture tips require the separate overlay path.
use crate::{CanvasGeometry, HostState};
use sutu_native_protocol::CanvasTool;
use windows::Win32::{
    Foundation::{BOOL, HANDLE},
    Graphics::Gdi::{
        CreateBitmap, CreateDIBSection, DeleteObject, BITMAPINFO, BI_RGB, DIB_RGB_COLORS, HBITMAP,
        HDC,
    },
    UI::WindowsAndMessaging::{
        CreateIconIndirect, DestroyCursor, GetCursor, LoadCursorW, SetCursor, HCURSOR, ICONINFO,
        IDC_ARROW, IDC_CROSS,
    },
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Spec {
    diameter_q4: u16,
    dpi_q4: u16,
}
impl Spec {
    fn new(state: &HostState, geometry: CanvasGeometry, pan: bool) -> Option<Self> {
        if pan
            || state.temporary_eyedropper
            || !matches!(state.tool, CanvasTool::Brush | CanvasTool::Eraser)
            || !state.round_brush.is_some_and(|r| !r.static_tip)
        {
            return None;
        }
        let p = geometry.placement();
        let logical = state.brush_size as f32 * p.logical_zoom;
        let physical = logical * p.dpi_scale;
        // Match the previous small hardware range, bounded by actual device
        // pixels too; do not silently clamp a genuinely oversize cursor.
        if !logical.is_finite()
            || logical > 96.
            || physical > 96.
            || !(0.5..=8.).contains(&p.dpi_scale)
        {
            return None;
        }
        Some(Self {
            diameter_q4: (physical.max(2.) * 4.).round() as u16,
            dpi_q4: (p.dpi_scale * 4.).round() as u16,
        })
    }
    fn bitmap(self) -> CursorBitmap {
        let radius = f32::from(self.diameter_q4) / 8.;
        let dpi = f32::from(self.dpi_q4) / 4.;
        let margin = dpi * 0.75 + 1.5;
        let half = (radius + margin).ceil() as u32;
        let side = half * 2 + 1;
        let mut pixels = Vec::with_capacity((side * side * 4) as usize);
        let stride = side.div_ceil(16) * 2;
        let mut mask = vec![0u8; (stride * side) as usize];
        for y in 0..side {
            for x in 0..side {
                let d = ((x as f32 - half as f32).hypot(y as f32 - half as f32) - radius).abs();
                let white = 0.9 * (dpi * 0.75 + 0.5 - d).clamp(0., 1.);
                let black = 0.8 * (dpi * 0.5 + 0.5 - d).clamp(0., 1.);
                let a = ((black + white * (1. - black)) * 255.).round() as u8;
                let rgb = (white * (1. - black) * 255.).round() as u8;
                pixels.extend([rgb, rgb, rgb, a]);
                if a == 0 {
                    mask[(y * stride + x / 8) as usize] |= 0x80 >> (x % 8);
                }
            }
        }
        CursorBitmap {
            side,
            hotspot: half,
            pixels,
            mask,
        }
    }
}
struct CursorBitmap {
    side: u32,
    hotspot: u32,
    pixels: Vec<u8>,
    mask: Vec<u8>,
}
struct Bitmap(HBITMAP);
impl Drop for Bitmap {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = DeleteObject(self.0);
            }
        }
    }
}
struct OwnedCursor(HCURSOR);
impl Drop for OwnedCursor {
    fn drop(&mut self) {
        // Cursor resources created via CreateIconIndirect are never shared.
        unsafe {
            if GetCursor() == self.0 {
                if let Ok(arrow) = LoadCursorW(None, IDC_ARROW) {
                    SetCursor(arrow);
                }
            }
            let _ = DestroyCursor(self.0);
        }
    }
}
impl OwnedCursor {
    fn create(spec: Spec) -> Result<Self> {
        let b = spec.bitmap();
        let mut info = BITMAPINFO::default();
        info.bmiHeader.biSize = std::mem::size_of_val(&info.bmiHeader) as u32;
        info.bmiHeader.biWidth = b.side as i32;
        info.bmiHeader.biHeight = -(b.side as i32);
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        info.bmiHeader.biCompression = BI_RGB.0;
        info.bmiHeader.biSizeImage = b.pixels.len() as u32;
        let mut bits = std::ptr::null_mut();
        let color = Bitmap(unsafe {
            CreateDIBSection(
                HDC::default(),
                &info,
                DIB_RGB_COLORS,
                &mut bits,
                HANDLE::default(),
                0,
            )?
        });
        if bits.is_null() {
            return Err("no hardware cursor bitmap pixels".into());
        }
        unsafe {
            std::ptr::copy_nonoverlapping(b.pixels.as_ptr(), bits.cast::<u8>(), b.pixels.len());
        }
        let mask = Bitmap(unsafe {
            CreateBitmap(
                b.side as i32,
                b.side as i32,
                1,
                1,
                Some(b.mask.as_ptr().cast()),
            )
        });
        if mask.0.is_invalid() {
            return Err("hardware cursor mask creation failed".into());
        }
        let icon = unsafe {
            CreateIconIndirect(&ICONINFO {
                fIcon: BOOL(0),
                xHotspot: b.hotspot,
                yHotspot: b.hotspot,
                hbmMask: mask.0,
                hbmColor: color.0,
            })?
        };
        Ok(Self(HCURSOR(icon.0)))
    }
}
#[derive(Default)]
pub(super) struct HardwareCursor {
    spec: Option<Spec>,
    owned: Option<OwnedCursor>,
}
impl HardwareCursor {
    /// Called on owner events; no allocation on unchanged size/zoom/DPI.
    pub fn update(
        &mut self,
        state: &HostState,
        geometry: CanvasGeometry,
        pan: bool,
        hidden: bool,
    ) -> HCURSOR {
        let spec = Spec::new(state, geometry, pan);
        if spec != self.spec {
            let next = match spec.map(OwnedCursor::create).transpose() {
                Ok(next) => next,
                Err(error) => {
                    eprintln!("Native hardware cursor fallback: {error}");
                    None
                }
            };
            if !hidden
                && self
                    .owned
                    .as_ref()
                    .is_some_and(|old| unsafe { GetCursor() == old.0 })
            {
                if let Some(handle) = next
                    .as_ref()
                    .map(|v| v.0)
                    .or_else(|| unsafe { LoadCursorW(None, IDC_CROSS).ok() })
                {
                    unsafe {
                        SetCursor(handle);
                    }
                }
            }
            self.owned = next;
            self.spec = spec;
        }
        self.owned.as_ref().map_or(HCURSOR::default(), |v| v.0)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::{
        Graphics::Gdi::{GetObjectW, BITMAP},
        UI::WindowsAndMessaging::{GetIconInfo, HICON},
    };
    #[test]
    fn owner_cursor_reuses_handle_at_same_geometry_and_bounds_device_size() {
        use crate::{CanvasPlacement, HostSession};
        use sutu_input::types::InputSourceV3;
        use sutu_native_engine::{
            brush::{BrushRecipe, PressureLut, RoundBrushSettings},
            CanvasSize, Engine, Limits,
        };
        let host = HostSession::new_round(
            Engine::new(7, CanvasSize::new(520, 260).unwrap(), Limits::default()),
            InputSourceV3::WinTab,
            BrushRecipe::round_v1(RoundBrushSettings::default(), PressureLut::linear()).unwrap(),
        );
        let mut state = host.state();
        let base = CanvasGeometry::new(
            1,
            CanvasPlacement {
                screen_origin: [0., 0.],
                physical_extent: [520, 260],
                document_origin: [0., 0.],
                logical_zoom: 1.,
                dpi_scale: 2.,
            },
        )
        .unwrap();
        let mut cursor = HardwareCursor::default();
        let first = cursor.update(&state, base, false, true);
        assert!(!first.is_invalid());
        assert_eq!(cursor.update(&state, base, false, true), first);
        let zoom = base
            .update(CanvasPlacement {
                logical_zoom: 2.,
                ..base.placement()
            })
            .unwrap();
        let second = cursor.update(&state, zoom, false, true);
        assert!(!second.is_invalid());
        assert_ne!(first, second);
        let large = zoom
            .update(CanvasPlacement {
                logical_zoom: 3.,
                ..zoom.placement()
            })
            .unwrap();
        assert!(cursor.update(&state, large, false, true).is_invalid());
        state.round_brush.as_mut().unwrap().static_tip = true;
        assert!(cursor.update(&state, base, false, true).is_invalid());
        state.round_brush.as_mut().unwrap().static_tip = false;
        state.tool = CanvasTool::Eyedropper;
        assert!(cursor.update(&state, base, false, true).is_invalid());
        state.tool = CanvasTool::Eraser;
        assert!(!cursor.update(&state, base, false, true).is_invalid());
        assert!(cursor.update(&state, base, true, true).is_invalid());
    }
    #[test]
    fn actual_ring_cursor_resource_has_exact_hotspot_and_transparent_center() {
        let spec = Spec {
            diameter_q4: 256,
            dpi_q4: 4,
        };
        let b = spec.bitmap();
        let center = ((b.hotspot * b.side + b.hotspot) * 4) as usize;
        assert_eq!(&b.pixels[center..center + 4], &[0; 4]);
        let changed = b
            .pixels
            .as_chunks::<4>()
            .0
            .iter()
            .filter(|px| px[3] > 0)
            .count();
        assert!(changed > 150);
        assert!(b.pixels.as_chunks::<4>().0.iter().all(|px| px[0] <= px[3]));
        let owned = OwnedCursor::create(spec).unwrap();
        let mut icon = ICONINFO::default();
        unsafe {
            GetIconInfo(HICON(owned.0 .0), &mut icon).unwrap();
        }
        let _mask = Bitmap(icon.hbmMask);
        let color = Bitmap(icon.hbmColor);
        assert!(!icon.fIcon.as_bool());
        assert_eq!((icon.xHotspot, icon.yHotspot), (b.hotspot, b.hotspot));
        let mut bitmap = BITMAP::default();
        assert_ne!(
            unsafe {
                GetObjectW(
                    color.0,
                    std::mem::size_of::<BITMAP>() as i32,
                    Some((&mut bitmap as *mut BITMAP).cast()),
                )
            },
            0
        );
        assert_eq!(
            (bitmap.bmWidth, bitmap.bmHeight),
            (b.side as i32, b.side as i32)
        );
        // Never install the cursor in a test; verify actual OS handle only.
        println!("PASS actual Win32 cursor resource {}x{}, hotspot {}, {} ring pixels; no OS cursor installed",b.side,b.side,b.hotspot,changed);
    }
}
