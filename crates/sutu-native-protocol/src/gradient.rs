//! Compact owner/panel gradient configuration (basis points).
use crate::PanelBlendMode;
use serde::{Deserialize, Serialize};
pub const MAX_GRADIENT_STOPS: usize = 32;
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GradientShape {
    #[default]
    Linear,
    Radial,
    Angle,
    Reflected,
    Diamond,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GradientSource {
    Fixed,
    Foreground,
    Background,
}
/// Position, midpoint, source, fixed RGB. Preserve list identity across a drag.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct GradientColorStop(pub u16, pub u16, pub GradientSource, pub [u8; 3]);
// Compact three-number wire tuple: source occupies the upper byte, RGB
// occupies the low 24 bits. This preserves the existing 4 KiB frame budget
// even with eight long layer labels and both maximally populated rails.
impl Serialize for GradientColorStop {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let source = match self.2 {
            GradientSource::Fixed => 0,
            GradientSource::Foreground => 1,
            GradientSource::Background => 2,
        };
        let packed = (source << 24)
            | (u32::from(self.3[0]) << 16)
            | (u32::from(self.3[1]) << 8)
            | u32::from(self.3[2]);
        (self.0, self.1, packed).serialize(serializer)
    }
}
impl<'de> Deserialize<'de> for GradientColorStop {
    fn deserialize<D: serde::Deserializer<'de>>(decoder: D) -> Result<Self, D::Error> {
        let (p, m, packed) = <(u16, u16, u32)>::deserialize(decoder)?;
        let source = match packed >> 24 {
            0 => GradientSource::Fixed,
            1 => GradientSource::Foreground,
            2 => GradientSource::Background,
            _ => return Err(serde::de::Error::custom("invalid gradient color source")),
        };
        Ok(Self(
            p,
            m,
            source,
            [
                ((packed >> 16) & 255) as u8,
                ((packed >> 8) & 255) as u8,
                (packed & 255) as u8,
            ],
        ))
    }
}
/// Position, midpoint, opacity.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct GradientOpacityStop(pub u16, pub u16, pub u16);
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GradientSettings {
    pub shape: GradientShape,
    pub blend: PanelBlendMode,
    pub opacity: u8,
    pub reverse: bool,
    pub dither: bool,
    pub transparency: bool,
    pub colors: Vec<GradientColorStop>,
    pub alphas: Vec<GradientOpacityStop>,
}
impl Default for GradientSettings {
    fn default() -> Self {
        Self {
            shape: GradientShape::Linear,
            blend: PanelBlendMode::Normal,
            opacity: 100,
            reverse: false,
            dither: false,
            transparency: true,
            colors: vec![
                GradientColorStop(0, 5000, GradientSource::Foreground, [0; 3]),
                GradientColorStop(10000, 5000, GradientSource::Background, [255; 3]),
            ],
            alphas: vec![
                GradientOpacityStop(0, 5000, 10000),
                GradientOpacityStop(10000, 5000, 10000),
            ],
        }
    }
}
impl GradientSettings {
    pub fn valid(&self) -> bool {
        let position = |p: u16, m: u16| p <= 10000 && (500..=9500).contains(&m);
        self.opacity <= 100
            && (2..=MAX_GRADIENT_STOPS).contains(&self.colors.len())
            && (2..=MAX_GRADIENT_STOPS).contains(&self.alphas.len())
            && self.colors.iter().all(|s| position(s.0, s.1))
            && self
                .alphas
                .iter()
                .all(|s| position(s.0, s.1) && s.2 <= 10000)
    }
}
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GradientState {
    pub settings: GradientSettings,
    pub foreground: [u8; 3],
    pub background: [u8; 3],
    pub budget_rejected: bool,
    #[serde(default)]
    pub round_available: bool,
}
