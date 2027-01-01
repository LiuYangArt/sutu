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
