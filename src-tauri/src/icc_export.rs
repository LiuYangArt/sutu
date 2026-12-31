// V1 accepts only straight sRGB RGBA8 from a controlled 2D canvas, never arbitrary profiles.
use moxcms::ColorProfile;
use tauri::ipc::{InvokeBody, Request, Response};

#[tauri::command]
pub async fn encode_display_p3(request: Request<'_>) -> Result<Response, String> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("Expected binary RGBA8".into());
    };
    validate(data)?;
    let frame = data.clone();
    tauri::async_runtime::spawn_blocking(move || encode(&frame).map(Response::new))
        .await
        .map_err(|e| e.to_string())?
}

fn validate(data: &[u8]) -> Result<(u32, u32), String> {
    if data.len() < 12 || &data[..4] != b"SR08" {
        return Err("Expected SR08".into());
    }
    let w = u32::from_le_bytes(data[4..8].try_into().map_err(|_| "Invalid header")?);
    let h = u32::from_le_bytes(data[8..12].try_into().map_err(|_| "Invalid header")?);
    if w == 0
        || h == 0
        || w > 16384
        || h > 16384
        || w * h > 4096 * 4096
        || data.len() != 12 + (w * h * 4) as usize
    {
        return Err("Invalid RGBA8 dimensions or size".into());
    }
    Ok((w, h))
}

fn profile() -> Result<Vec<u8>, String> {
    let mut p = ColorProfile::new_display_p3();
    // Use only the D50-adapted matrix/TRC, without conflicting video metadata.
    p.cicp = None;
    // ICC.1 display profiles require PCS D50 and the actual D65 -> D50
    // transform, not the Bradford cone response matrix.
    p.white_point = moxcms::Xyzd::new(0.9642, 1., 0.8249);
    p.media_white_point = Some(p.white_point);
    p.chromatic_adaptation = Some(moxcms::Matrix3d {
        v: [
            [1.047886, 0.022919, -0.050216],
            [0.029582, 0.990484, -0.017079],
            [-0.009252, 0.015073, 0.751678],
        ],
    });
    let mut bytes = p.encode().map_err(|e| e.to_string())?;
    bytes.resize(bytes.len().next_multiple_of(4), 0);
    let size = bytes.len() as u32;
    bytes[..4].copy_from_slice(&size.to_be_bytes());
    Ok(bytes)
}

// CSS Color 4 linear sRGB -> XYZ D65 -> linear Display P3.
fn convert(data: &[u8]) -> Vec<u8> {
    let linear: [f64; 256] = std::array::from_fn(|v| {
        let x = v as f64 / 255.;
        if x <= 0.04045 {
            x / 12.92
        } else {
            ((x + 0.055) / 1.055).powf(2.4)
        }
    });
    let byte = |v: f64| {
        let x = if v <= 0.0031308 {
            12.92 * v
        } else {
            1.055 * v.powf(1. / 2.4) - 0.055
        };
        (x * 255.).round() as u8
    };
    let mut out = data.to_vec();
    for c in out.chunks_exact_mut(4) {
        let [r, g, b] = [c[0], c[1], c[2]].map(|v| linear[v as usize]);
        c[0] = byte(0.8224619687 * r + 0.1775380313 * g);
        c[1] = byte(0.0331941989 * r + 0.9668058011 * g);
        c[2] = byte(0.0170826307 * r + 0.0723974407 * g + 0.9105199286 * b);
    }
    out
}

fn encode(data: &[u8]) -> Result<Vec<u8>, String> {
    let (width, height) = validate(data)?;
    let icc = profile()?;
    let mut info = png::Info::with_size(width, height);
    info.color_type = png::ColorType::Rgba;
    info.bit_depth = png::BitDepth::Eight;
    info.icc_profile = Some(icc.into());
    let mut bytes = Vec::new();
    {
        let mut writer = png::Encoder::with_info(&mut bytes, info)
            .map_err(|e| e.to_string())?
            .write_header()
            .map_err(|e| e.to_string())?;
        let pixels = convert(&data[12..]);
        writer
            .write_image_data(&pixels)
            .map_err(|e| e.to_string())?;
        writer.finish().map_err(|e| e.to_string())?;
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn chart() {
        let mut frame = b"SR08\x04\0\0\0\x01\0\0\0".to_vec();
        frame.extend([
            255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 0, 128, 128, 128, 42,
        ]);
        let image = encode(&frame).unwrap();
        let mut reader = png::Decoder::new(std::io::Cursor::new(image))
            .read_info()
            .unwrap();
        let bytes = reader.info().icc_profile.as_deref().unwrap();
        assert_eq!(bytes.len() % 4, 0);
        let parsed = ColorProfile::new_from_slice(bytes).unwrap();
        assert!((parsed.chromatic_adaptation.unwrap().v[0][0] - 1.047886).abs() < 0.00002);
        assert!((parsed.media_white_point.unwrap().z - 0.8249).abs() < 0.00002);
        let mut rgb = [0; 16];
        reader.next_frame(&mut rgb).unwrap();
        println!("Display P3: {rgb:?}");
        // D65 sRGB -> XYZ -> P3, standard piecewise transfer, nearest byte.
        for (i, expected) in [
            234, 51, 35, 255, 117, 251, 76, 128, 0, 0, 245, 0, 128, 128, 128, 42,
        ]
        .into_iter()
        .enumerate()
        {
            assert!(rgb[i].abs_diff(expected) <= u8::from(i % 4 != 3));
        }
        frame[3] = 16;
        assert!(encode(&frame).is_err());
        frame[3] = b'8';
        frame.pop();
        assert!(encode(&frame).is_err());
    }
}
