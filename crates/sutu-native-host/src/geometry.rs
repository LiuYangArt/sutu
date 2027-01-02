//! The window owner freezes one geometry snapshot for both the GPU viewport
//! and inverse physical pen mapping. Panel-only changes need not change it.
use crate::Viewport;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CanvasPlacement {
    /// Physical screen-space canvas client origin (not logical UI pixels).
    pub screen_origin: [f32; 2],
    pub physical_extent: [u32; 2],
    /// Document coordinates visible at the top-left of the drawable client.
    pub document_origin: [f32; 2],
    pub logical_zoom: f32,
    pub dpi_scale: f32,
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CanvasGeometry {
    revision: u64,
    placement: CanvasPlacement,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum GeometryError {
    InvalidTransform,
    RevisionExhausted,
}
impl CanvasGeometry {
    pub fn new(revision: u64, placement: CanvasPlacement) -> Result<Self, GeometryError> {
        let scale = placement.logical_zoom * placement.dpi_scale;
        if !placement.logical_zoom.is_finite()
            || placement.logical_zoom <= 0.0
            || !placement.dpi_scale.is_finite()
            || placement.dpi_scale <= 0.0
            || !(0.01..=128.0).contains(&scale)
            || !placement
                .screen_origin
                .into_iter()
                .chain(placement.document_origin)
                .all(f32::is_finite)
            || (0..2).any(|i| {
                !(placement.screen_origin[i] - placement.document_origin[i] * scale).is_finite()
            })
        {
            return Err(GeometryError::InvalidTransform);
        }
        Ok(Self {
            revision,
            placement,
        })
    }
    /// Start with the whole document centered in a visible workspace margin.
    pub fn fit_document(self, size: sutu_native_engine::CanvasSize) -> Result<Self, GeometryError> {
        let mut p = self.placement;
        let extent = p.physical_extent.map(|v| v as f32);
        if extent.contains(&0.) {
            return Ok(self);
        }
        let canvas = [size.width() as f32, size.height() as f32];
        let margin = (24. * p.dpi_scale).min(extent[0].min(extent[1]) * 0.15);
        let scale = ((extent[0] - 2. * margin) / canvas[0])
            .min((extent[1] - 2. * margin) / canvas[1])
            .clamp(0.01, 128.);
        p.logical_zoom = scale / p.dpi_scale;
        p.document_origin = std::array::from_fn(|i| (canvas[i] - extent[i] / scale) * 0.5);
        self.update(p)
    }
    pub fn revision(self) -> u64 {
        self.revision
    }
    pub fn placement(self) -> CanvasPlacement {
        self.placement
    }
    /// Only a new effective placement invalidates existing pointer/render geometry.
    pub fn update(self, placement: CanvasPlacement) -> Result<Self, GeometryError> {
        if self.placement == placement {
            return Ok(self);
        }
        Self::new(
            self.revision
                .checked_add(1)
                .ok_or(GeometryError::RevisionExhausted)?,
            placement,
        )
    }
    /// Native resize/DPI/move carries window metrics, not camera state.
    pub fn update_window(self, mut placement: CanvasPlacement) -> Result<Self, GeometryError> {
        placement.document_origin = self.placement.document_origin;
        if !placement.dpi_scale.is_finite() || placement.dpi_scale <= 0.0 {
            return Err(GeometryError::InvalidTransform);
        }
        // Very high DPI must not invalidate the GPU's supported scale.
        placement.logical_zoom = self
            .placement
            .logical_zoom
            .clamp(0.01 / placement.dpi_scale, 128.0 / placement.dpi_scale);
        self.update(placement)
    }

    /// Keep the document point underneath a physical screen-space wheel anchor.
    /// One Windows wheel notch is the existing Sutu 1.2x step. Fractional
    /// deltas preserve high-resolution wheel input without extra sessions.
    pub fn wheel_zoom(self, screen: [f32; 2], delta: i16) -> Result<Self, GeometryError> {
        if !screen.into_iter().all(f32::is_finite) {
            return Err(GeometryError::InvalidTransform);
        }
        if delta == 0 || !self.contains_screen(screen) {
            return Ok(self);
        }
        let mut p = self.placement;
        let min = 0.1f64.max(0.01 / f64::from(p.dpi_scale));
        let max = 32f64.min(128. / f64::from(p.dpi_scale));
        if min > max {
            return Err(GeometryError::InvalidTransform);
        }
        let next = (f64::from(p.logical_zoom) * 1.2f64.powf(f64::from(delta) / 120.))
            .clamp(min, max) as f32;
        if next == p.logical_zoom {
            return Ok(self);
        }
        let old_scale = f64::from(self.physical_scale());
        let new_scale = f64::from(next * p.dpi_scale);
        for (i, coordinate) in screen.into_iter().enumerate() {
            let local = f64::from(coordinate) - f64::from(p.screen_origin[i]);
            p.document_origin[i] =
                (f64::from(p.document_origin[i]) + local / old_scale - local / new_scale) as f32;
        }
        p.logical_zoom = next;
        self.update(p)
    }

    /// Positive screen drag moves document content in that same direction.
    pub fn pan_screen(self, delta: [f64; 2]) -> Result<Self, GeometryError> {
        if !delta.into_iter().all(f64::is_finite) {
            return Err(GeometryError::InvalidTransform);
        }
        let mut p = self.placement;
        for (i, d) in delta.into_iter().enumerate() {
            p.document_origin[i] =
                (f64::from(p.document_origin[i]) - d / f64::from(self.physical_scale())) as f32;
        }
        self.update(p)
    }
    pub fn physical_scale(self) -> f32 {
        self.placement.logical_zoom * self.placement.dpi_scale
    }
    pub fn input_viewport(self) -> Viewport {
        let scale = self.physical_scale();
        Viewport {
            revision: self.revision,
            physical_origin_x: self.placement.screen_origin[0]
                - self.placement.document_origin[0] * scale,
            physical_origin_y: self.placement.screen_origin[1]
                - self.placement.document_origin[1] * scale,
            physical_per_document_pixel: scale,
        }
    }
    /// The GPU draws in canvas-local physical coordinates. Same transform as input.
    pub fn render_parameters(self) -> ([u32; 2], [f32; 2], f32) {
        (
            self.placement.physical_extent,
            self.placement.document_origin,
            self.physical_scale(),
        )
    }
    /// Hit-test only new Downs; the chosen owner retains a captured pointer session.
    pub fn contains_screen(self, point: [f32; 2]) -> bool {
        (0..2).all(|i| {
            point[i] >= self.placement.screen_origin[i]
                && point[i] - self.placement.screen_origin[i]
                    < (self.placement.physical_extent[i] as f32)
        })
    }
}
