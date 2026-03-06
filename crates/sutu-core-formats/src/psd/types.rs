use byteorder::{BigEndian, WriteBytesExt};
use std::io::{self, Write};

pub const PSD_SIGNATURE: &[u8; 4] = b"8BPS";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u16)]
pub enum ColorMode {
    Rgb = 3,
}

#[derive(Debug, Clone)]
pub struct PsdHeader {
    pub version: u16,
    pub channels: u16,
    pub height: u32,
    pub width: u32,
    pub depth: u16,
    pub color_mode: u16,
}

impl PsdHeader {
    pub fn new_rgba(width: u32, height: u32) -> Self {
        Self {
            version: 1,
            channels: 4,
            height,
            width,
            depth: 8,
            color_mode: ColorMode::Rgb as u16,
        }
    }

    pub fn write<W: Write>(&self, writer: &mut W) -> io::Result<()> {
        writer.write_all(PSD_SIGNATURE)?;
        writer.write_u16::<BigEndian>(self.version)?;
        writer.write_all(&[0u8; 6])?;
        writer.write_u16::<BigEndian>(self.channels)?;
        writer.write_u32::<BigEndian>(self.height)?;
        writer.write_u32::<BigEndian>(self.width)?;
        writer.write_u16::<BigEndian>(self.depth)?;
        writer.write_u16::<BigEndian>(self.color_mode)?;
        Ok(())
    }
}

#[derive(Debug, Clone)]
pub struct ChannelInfo {
    pub id: i16,
    pub data_length: u32,
}

impl ChannelInfo {
    pub fn write<W: Write>(&self, writer: &mut W) -> io::Result<()> {
        writer.write_i16::<BigEndian>(self.id)?;
        writer.write_u32::<BigEndian>(self.data_length)?;
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct LayerFlags {
    pub transparency_protected: bool,
    pub visible: bool,
    pub obsolete: bool,
    pub has_useful_info: bool,
    pub pixel_data_irrelevant: bool,
}

impl LayerFlags {
    pub fn to_byte(self) -> u8 {
        let mut flags = 0u8;
        if self.transparency_protected {
            flags |= 0x01;
        }
        if !self.visible {
            flags |= 0x02;
        }
        if self.obsolete {
            flags |= 0x04;
        }
        if self.has_useful_info {
            flags |= 0x08;
        }
        if self.pixel_data_irrelevant {
            flags |= 0x10;
        }
        flags
    }
}

#[derive(Debug)]
pub struct PreparedLayer {
    pub name: String,
    pub top: i32,
    pub left: i32,
    pub bottom: i32,
    pub right: i32,
    pub opacity: u8,
    pub blend_mode: [u8; 4],
    pub flags: LayerFlags,
    pub channels: Vec<PreparedChannel>,
}

#[derive(Debug)]
pub struct PreparedChannel {
    pub id: i16,
    pub row_counts: Vec<u16>,
    pub compressed_data: Vec<u8>,
}

impl PreparedChannel {
    pub fn data_length(&self) -> u32 {
        2 + (self.row_counts.len() as u32 * 2) + self.compressed_data.len() as u32
    }
}

#[derive(Debug, Clone, Copy)]
#[repr(u16)]
pub enum ImageResourceId {
    ResolutionInfo = 0x03ED,
}

#[derive(Debug, Clone)]
pub struct ResolutionInfo {
    pub h_res: u32,
    pub h_res_unit: u16,
    pub width_unit: u16,
    pub v_res: u32,
    pub v_res_unit: u16,
    pub height_unit: u16,
}

impl ResolutionInfo {
    pub fn new(dpi: u32) -> Self {
        Self {
            h_res: dpi << 16,
            h_res_unit: 1,
            width_unit: 1,
            v_res: dpi << 16,
            v_res_unit: 1,
            height_unit: 1,
        }
    }

    pub fn write<W: Write>(&self, writer: &mut W) -> io::Result<()> {
        writer.write_u32::<BigEndian>(self.h_res)?;
        writer.write_u16::<BigEndian>(self.h_res_unit)?;
        writer.write_u16::<BigEndian>(self.width_unit)?;
        writer.write_u32::<BigEndian>(self.v_res)?;
        writer.write_u16::<BigEndian>(self.v_res_unit)?;
        writer.write_u16::<BigEndian>(self.height_unit)?;
        Ok(())
    }
}
