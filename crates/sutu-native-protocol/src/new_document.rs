//! Small typed New PSD request shared by the host and independent UI.
//! The host still validates the engine schema before creating a document.
use serde::{Deserialize, Serialize};
pub const NEW_PSD_MAX_AXIS: u32 = 15_000;
pub const NEW_PSD_MAX_DPI: u32 = 65_535;
/// Current declared PSD writer bounds aggregate straight RGBA8 layers and
/// composite. This is a file-format budget, NOT a GPU residency limit.
pub const PSD8_RASTER_BUDGET_BYTES: usize = 128 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NewPsdSpec {
    pub width: u32,
    pub height: u32,
    pub dpi: u32,
}
impl Default for NewPsdSpec {
    fn default() -> Self {
        Self {
            width: 1024,
            height: 768,
            dpi: 72,
        }
    }
}
impl NewPsdSpec {
    pub fn validate(self) -> Result<(), &'static str> {
        validate_extent(self.width, self.height, self.dpi)?;
        // One initial 8-bit RGBA layer plus the composite must fit. More
        // layers and actual encoded bytes are still checked on Save As.
        if u64::from(self.width) * u64::from(self.height) * 8 > PSD8_RASTER_BUDGET_BYTES as u64 {
            return Err("Canvas exceeds the current one-layer PSD raster budget");
        }
        Ok(())
    }
}
fn validate_extent(width: u32, height: u32, dpi: u32) -> Result<(), &'static str> {
    if width == 0 || height == 0 || width > NEW_PSD_MAX_AXIS || height > NEW_PSD_MAX_AXIS {
        return Err("Canvas axes must be between 1 and 15000 px");
    }
    if dpi == 0 || dpi > NEW_PSD_MAX_DPI {
        return Err("DPI must be between 1 and 65535");
    }
    Ok(())
}

/// A blank sparse native F16 document is not an aggregate PSD raster.
/// Runtime tile/residency admission is independent of canvas dimensions.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NewNativeSpec {
    pub width: u32,
    pub height: u32,
    pub dpi: u32,
}
impl From<NewPsdSpec> for NewNativeSpec {
    fn from(spec: NewPsdSpec) -> Self {
        Self {
            width: spec.width,
            height: spec.height,
            dpi: spec.dpi,
        }
    }
}
impl NewNativeSpec {
    pub fn validate(self) -> Result<(), &'static str> {
        validate_extent(self.width, self.height, self.dpi)
    }
}
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum StartupDecision {
    New { spec: NewPsdSpec },
    NewNative { spec: NewNativeSpec },
    Open {},
    Cancel {},
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_sparse_extent_is_independent_of_psd_raster_budget() {
        let native = NewNativeSpec {
            width: 8192,
            height: 8192,
            dpi: 300,
        };
        assert!(native.validate().is_ok());
        assert!(NewPsdSpec {
            width: native.width,
            height: native.height,
            dpi: native.dpi
        }
        .validate()
        .is_err());
        assert!(NewNativeSpec {
            width: 15001,
            ..native
        }
        .validate()
        .is_err());
        assert!(NewNativeSpec { dpi: 0, ..native }.validate().is_err());
        assert!(serde_json::from_str::<StartupDecision>(r#"{"action":"new_native","spec":{"width":1,"height":1,"dpi":72,"path":"not permitted"}}"#).is_err());
    }
    #[test]
    fn validated_defaults_custom_boundary_and_strict_wire_format() {
        assert!(NewPsdSpec::default().validate().is_ok());
        let custom = NewPsdSpec {
            width: 1600,
            height: 900,
            dpi: 300,
        };
        assert!(custom.validate().is_ok());
        for decision in [
            StartupDecision::New { spec: custom },
            StartupDecision::NewNative {
                spec: NewNativeSpec::from(custom),
            },
            StartupDecision::Open {},
            StartupDecision::Cancel {},
        ] {
            let mut bytes = Vec::new();
            crate::write_frame(&mut bytes, &decision).unwrap();
            assert_eq!(
                crate::read_frame::<StartupDecision>(&mut std::io::Cursor::new(bytes)).unwrap(),
                Some(decision)
            );
        }
        assert!(serde_json::from_str::<StartupDecision>(
            r#"{"action":"open","path":"not allowed"}"#
        )
        .is_err());
        let mut bytes = Vec::new();
        crate::write_frame(&mut bytes, &custom).unwrap();
        assert_eq!(
            crate::read_frame::<NewPsdSpec>(&mut std::io::Cursor::new(bytes)).unwrap(),
            Some(custom)
        );
        assert!(serde_json::from_str::<NewPsdSpec>(
            r#"{"width":1,"height":1,"dpi":72,"unexpected":0}"#
        )
        .is_err());
        assert!(NewPsdSpec {
            width: 4096,
            height: 4096,
            dpi: 1
        }
        .validate()
        .is_ok());
        for invalid in [
            NewPsdSpec {
                width: 4097,
                height: 4096,
                dpi: 72,
            },
            NewPsdSpec { width: 0, ..custom },
            NewPsdSpec {
                width: 15001,
                height: 1,
                dpi: 72,
            },
            NewPsdSpec { dpi: 0, ..custom },
            NewPsdSpec {
                dpi: 65536,
                ..custom
            },
        ] {
            assert!(invalid.validate().is_err());
        }
    }
}
