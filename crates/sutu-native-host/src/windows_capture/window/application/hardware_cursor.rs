//! Local Win32 brush cursor: actual HCURSOR resource, independently
//! rendered by the OS. Extreme zoom/texture tips use the system fallback.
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
        IDC_ARROW, IDC_CROSS, IDC_SIZEALL,
    },
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Spec {
    diameter_q4: u16,
    dpi_q4: u16,
    roundness_percent: u8,
    angle_degrees: u16,
}
impl Spec {
    fn new(state: &HostState, geometry: CanvasGeometry, pan: bool) -> Option<Self> {
        let metrics = crate::cursor_policy::round_cursor_metrics(state, geometry, pan)?;
        if !metrics.hardware {
            return None;
        }
        let shape = state.round_brush?;
        if !(1..=100).contains(&shape.roundness_percent) || shape.angle_degrees >= 360 {
            return None;
        }
        Some(Self {
            roundness_percent: shape.roundness_percent,
            // Rotating a circle does not alter its bitmap or cache key.
            angle_degrees: if shape.roundness_percent == 100 {
                0
            } else {
                shape.angle_degrees
            },
            diameter_q4: (metrics.diameter * 4.).round() as u16,
            dpi_q4: (metrics.dpi * 4.).round() as u16,
        })
    }
    fn bitmap(self) -> CursorBitmap {
        let radius = f32::from(self.diameter_q4) / 8.;
        let dpi = f32::from(self.dpi_q4) / 4.;
        let margin = dpi * 0.75 + 1.5;
        let half = (radius + margin).ceil() as u32;
        let side = half * 2 + 1;
        let mut pixels = vec![0u8; (side * side * 4) as usize];
        let stride = side.div_ceil(16) * 2;
        let mut mask = vec![0xffu8; (stride * side) as usize];
        if self.roundness_percent != 100 {
            let mut bitmap = CursorBitmap {
                side,
                hotspot: half,
                pixels,
                mask,
            };
            bitmap.ellipse(
                radius,
                radius * f32::from(self.roundness_percent) / 100.,
                f32::from(self.angle_degrees).to_radians(),
                dpi,
            );
            return bitmap;
        }
        // Touch only the annular row spans, not the entire transparent disk.
        let inner = (radius - margin).max(0.);
        let outer = radius + margin;
        for y in 0..side {
            let dy = (y as f32 - half as f32).abs();
            if dy > outer {
                continue;
            }
            let high = (outer * outer - dy * dy).max(0.).sqrt().ceil() as u32;
            let low = (inner * inner - dy * dy).max(0.).sqrt().floor() as u32;
            for x in (half.saturating_sub(high)..=half.saturating_sub(low))
                .chain(half.saturating_add(low)..=half.saturating_add(high).min(side - 1))
            {
                let d = ((x as f32 - half as f32).hypot(dy) - radius).abs();
                let white = 0.9 * (dpi * 0.75 + 0.5 - d).clamp(0., 1.);
                let black = 0.8 * (dpi * 0.5 + 0.5 - d).clamp(0., 1.);
                let a = ((black + white * (1. - black)) * 255.).round() as u8;
                let rgb = (white * (1. - black) * 255.).round() as u8;
                let i = ((y * side + x) * 4) as usize;
                pixels[i..i + 4].copy_from_slice(&[rgb, rgb, rgb, a]);
                if a != 0 {
                    mask[(y * stride + x / 8) as usize] &= !(0x80 >> (x % 8));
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
impl CursorBitmap {
    // Path tessellated to subpixel sagitta, expanded only around each segment.
    // This is a cold OS cursor rebuild (shape/zoom/DPI change), never per move.
    fn ellipse(&mut self, rx: f32, ry: f32, angle: f32, dpi: f32) {
        let (s, c) = angle.sin_cos();
        let center = self.hotspot as f32;
        let count = (std::f32::consts::PI * (rx / 0.2).sqrt())
            .ceil()
            .clamp(32., 1024.) as u32;
        let margin = dpi * 0.75 + 0.5;
        let point = |i: u32| {
            let t = (i as f32) * std::f32::consts::TAU / (count as f32);
            let (st, ct) = t.sin_cos();
            let (x, y) = (rx * ct, ry * st);
            [center + x * c - y * s, center + x * s + y * c]
        };
        let mut a = point(0);
        for i in 1..=count {
            let b = if i == count { point(0) } else { point(i) };
            let lo = std::array::from_fn::<_, 2, _>(|j| {
                (a[j].min(b[j]) - margin).floor().max(0.) as u32
            });
            let hi = std::array::from_fn::<_, 2, _>(|j| {
                (a[j].max(b[j]) + margin).ceil().min((self.side - 1) as f32) as u32
            });
            let delta = [b[0] - a[0], b[1] - a[1]];
            let norm = delta[0] * delta[0] + delta[1] * delta[1];
            for y in lo[1]..=hi[1] {
                for x in lo[0]..=hi[0] {
                    let q = [x as f32 - a[0], y as f32 - a[1]];
                    let t = if norm > 0. {
                        (q[0] * delta[0] + q[1] * delta[1]) / norm
                    } else {
                        0.
                    };
                    let t = t.clamp(0., 1.);
                    let d = (q[0] - t * delta[0]).hypot(q[1] - t * delta[1]);
                    let white = 0.9 * (dpi * 0.75 + 0.5 - d).clamp(0., 1.);
                    let black = 0.8 * (dpi * 0.5 + 0.5 - d).clamp(0., 1.);
                    let alpha = ((black + white * (1. - black)) * 255.).round() as u8;
                    let offset = ((y * self.side + x) * 4) as usize;
                    // Union adjacent segments rather than double blending.
                    if alpha > self.pixels[offset + 3] {
                        let rgb = (white * (1. - black) * 255.).round() as u8;
                        self.pixels[offset..offset + 4].copy_from_slice(&[rgb, rgb, rgb, alpha]);
                        let stride = self.side.div_ceil(16) * 2;
                        self.mask[(y * stride + x / 8) as usize] &= !(0x80 >> (x % 8));
                    }
                }
            }
            a = b;
        }
    }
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
    move_handle: Option<HCURSOR>,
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
        if !pan && state.tool == CanvasTool::Move && state.transform.is_none_or(|t| t.move_only) {
            return *self.move_handle.get_or_insert_with(|| {
                unsafe { LoadCursorW(None, IDC_SIZEALL) }.unwrap_or_default()
            });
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
        let initial_size = state.brush_size;
        state.round_brush.as_mut().unwrap().angle_degrees = 35;
        assert_eq!(cursor.update(&state, zoom, false, true), second); // perfect circle
        state.round_brush.as_mut().unwrap().roundness_percent = 25;
        let ellipse = cursor.update(&state, zoom, false, true);
        assert!(!ellipse.is_invalid());
        assert_ne!(ellipse, second);
        assert_eq!(cursor.update(&state, zoom, false, true), ellipse);
        state.round_brush.as_mut().unwrap().angle_degrees = 90;
        let rotated = cursor.update(&state, zoom, false, true);
        assert!(!rotated.is_invalid());
        assert_ne!(rotated, ellipse);
        state.round_brush.as_mut().unwrap().roundness_percent = 100;
        state.round_brush.as_mut().unwrap().angle_degrees = 0;
        state.brush_size = 150;
        let medium = cursor.update(&state, base, false, true);
        assert!(!medium.is_invalid());
        assert_eq!(cursor.update(&state, base, false, true), medium);
        assert!(!cursor.update(&state, zoom, false, true).is_invalid());
        state.brush_size = 1024;
        let maximum = cursor.update(&state, base, false, true);
        assert!(!maximum.is_invalid());
        assert_eq!(cursor.update(&state, base, false, true), maximum);
        // Beyond the bounded 2048 physical px system resource, never
        // switch back to a GPU cursor.
        assert!(cursor.update(&state, zoom, false, true).is_invalid());
        state.brush_size = initial_size;
        state.round_brush.as_mut().unwrap().static_tip = true;
        assert!(cursor.update(&state, base, false, true).is_invalid());
        state.round_brush.as_mut().unwrap().static_tip = false;
        state.tool = CanvasTool::Move;
        let move_cursor = cursor.update(&state, base, false, true);
        assert!(!move_cursor.is_invalid());
        assert_eq!(cursor.update(&state, base, false, true), move_cursor);
        assert!(cursor.update(&state, base, true, true).is_invalid());
        state.tool = CanvasTool::Eyedropper;
        assert!(cursor.update(&state, base, false, true).is_invalid());
        state.tool = CanvasTool::Eraser;
        assert!(!cursor.update(&state, base, false, true).is_invalid());
        assert!(cursor.update(&state, base, true, true).is_invalid());
    }
    #[test]
    fn sparse_ring_raster_matches_original_pixel_equation() {
        for (diameter, dpi) in [(64, 4), (150, 6), (1024, 4)] {
            let spec = Spec {
                diameter_q4: diameter * 4,
                dpi_q4: dpi,
                roundness_percent: 100,
                angle_degrees: 0,
            };
            let b = spec.bitmap();
            let radius = f32::from(spec.diameter_q4) / 8.;
            let dpi = f32::from(spec.dpi_q4) / 4.;
            for y in 0..b.side {
                for x in 0..b.side {
                    let d = ((x as f32 - b.hotspot as f32).hypot(y as f32 - b.hotspot as f32)
                        - radius)
                        .abs();
                    let white = 0.9 * (dpi * 0.75 + 0.5 - d).clamp(0., 1.);
                    let black = 0.8 * (dpi * 0.5 + 0.5 - d).clamp(0., 1.);
                    let a = ((black + white * (1. - black)) * 255.).round() as u8;
                    let rgb = (white * (1. - black) * 255.).round() as u8;
                    let i = ((y * b.side + x) * 4) as usize;
                    assert_eq!(&b.pixels[i..i + 4], &[rgb, rgb, rgb, a]);
                }
            }
        }
    }

    #[test]
    fn actual_ring_cursor_resource_has_exact_hotspot_and_transparent_center() {
        for diameter in [64, 150, 300, 512, 1024, 2048] {
            verify_resource(Spec {
                diameter_q4: diameter * 4,
                dpi_q4: 4,
                roundness_percent: 100,
                angle_degrees: 0,
            });
        }
    }

    #[test]
    fn rotated_ellipse_system_resource_has_physical_tip_shape_and_hotspot() {
        let horizontal = Spec {
            diameter_q4: 400 * 4,
            dpi_q4: 4,
            roundness_percent: 25,
            angle_degrees: 0,
        };
        let b = horizontal.bitmap();
        let alpha = |b: &CursorBitmap, dx: i32, dy: i32| {
            let x = (b.hotspot as i32 + dx) as u32;
            let y = (b.hotspot as i32 + dy) as u32;
            b.pixels[((y * b.side + x) * 4 + 3) as usize]
        };
        assert!(alpha(&b, 200, 0) > 180);
        assert!(alpha(&b, 0, 50) > 180);
        assert_eq!(alpha(&b, 0, 200), 0);
        assert_eq!(alpha(&b, 50, 0), 0);
        assert_eq!(alpha(&b, 0, 0), 0);
        let vertical = Spec {
            angle_degrees: 90,
            ..horizontal
        };
        let b = vertical.bitmap();
        assert!(alpha(&b, 0, 200) > 180);
        assert!(alpha(&b, 50, 0) > 180);
        assert_eq!(alpha(&b, 200, 0), 0);
        assert_eq!(alpha(&b, 0, 50), 0);
        let slanted = Spec {
            angle_degrees: 45,
            ..horizontal
        };
        let b = slanted.bitmap();
        assert!(alpha(&b, 141, 141) > 180);
        assert_eq!(alpha(&b, 141, -141), 0);
        for spec in [
            horizontal,
            vertical,
            slanted,
            Spec {
                diameter_q4: 2048 * 4,
                angle_degrees: 35,
                ..horizontal
            },
        ] {
            verify_resource(spec);
        }
    }
    fn verify_resource(spec: Spec) {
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
