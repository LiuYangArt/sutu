//! Measure only the shared path API. Never overwrite the input or a previous run.
use std::{env, fs, path::PathBuf, time::Instant};
use sutu_core_formats::{load_project_core_from_path, save_project_core_to_path, FileFormat};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = env::args_os().skip(1);
    let input = PathBuf::from(args.next().ok_or("expected input.psd")?);
    let dir = PathBuf::from(args.next().ok_or("expected new output directory")?);
    let count: usize = args
        .next()
        .ok_or("expected run count")?
        .to_string_lossy()
        .parse()?;
    assert!((1..=100).contains(&count));
    let edit = args.next().is_some_and(|arg| arg == "--edit-sparse");
    fs::create_dir(&dir)?;
    let path = dir.join("copy.psd");
    println!("iteration,width,height,layers,open_ms,parse_ms,decode_cache_ms,save_ms,sync_ms,in_bytes,out_bytes");
    for i in 0..count {
        let start = Instant::now();
        let mut doc = load_project_core_from_path(&input)?;
        let opened = start.elapsed().as_secs_f64() * 1000.;
        if edit {
            edit_sparse_fixture(&mut doc);
        }
        let b = doc.benchmark.as_ref().ok_or("expected PSD timing")?;
        let save = Instant::now();
        save_project_core_to_path(&path, FileFormat::Psd, &doc)?;
        let written = save.elapsed().as_secs_f64() * 1000.;
        let flush = Instant::now();
        fs::OpenOptions::new().write(true).open(&path)?.sync_all()?;
        let synced = flush.elapsed().as_secs_f64() * 1000.;
        println!(
            "{i},{},{},{},{opened:.3},{:.3},{:.3},{written:.3},{synced:.3},{},{}",
            doc.width,
            doc.height,
            doc.layers.len(),
            b.format_parse_ms,
            b.decode_cache_ms,
            fs::metadata(&input)?.len(),
            fs::metadata(&path)?.len()
        );
    }
    let copy = load_project_core_from_path(&path)?;
    eprintln!(
        "Sutu reopened {}x{}, {} layers",
        copy.width,
        copy.height,
        copy.layers.len()
    );
    Ok(())
}

// A known 32x4 opaque dab inside the last, visible synthetic layer.
fn edit_sparse_fixture(doc: &mut sutu_core_formats::ProjectDataCore) {
    assert_eq!((doc.width, doc.height, doc.layers.len()), (4096, 4096, 12));
    let top = doc.layers.iter_mut().find(|l| l.name == "Sheet11").unwrap();
    let raster = top.raster_payload.as_mut().unwrap();
    assert_eq!(raster.rgba_codec, "raw_rgba_lz4");
    let mut pixels = lz4_flex::decompress_size_prepended(&raster.rgba_bytes).unwrap();
    let mut flat = image::load_from_memory(doc.flattened_png_bytes.as_ref().unwrap())
        .unwrap()
        .to_rgba8();
    for y in 42..46 {
        for x in 48..80 {
            let dx = 11 * 349 + x;
            let dy = (11 * 733) % 3841 + y;
            let index = (((dy - top.offset_y as u32) * raster.rgba_width + dx
                - top.offset_x as u32)
                * 4) as usize;
            let rgba = [255, 0, 127, 255];
            pixels[index..index + 4].copy_from_slice(&rgba);
            flat.put_pixel(dx, dy, image::Rgba(rgba));
        }
    }
    raster.rgba_bytes = lz4_flex::compress_prepend_size(&pixels);
    let mut buffer = std::io::Cursor::new(Vec::new());
    flat.write_to(&mut buffer, image::ImageFormat::Png).unwrap();
    doc.flattened_png_bytes = Some(buffer.into_inner());
}
