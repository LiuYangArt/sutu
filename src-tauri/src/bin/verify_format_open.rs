#![allow(clippy::print_stdout)]

use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Instant;

use sutu_core_formats::load_project_core_from_path;

fn main() -> ExitCode {
    let paths: Vec<PathBuf> = std::env::args_os().skip(1).map(PathBuf::from).collect();
    if paths.is_empty() {
        eprintln!("Usage: cargo run --manifest-path src-tauri/Cargo.toml --bin verify_format_open -- <file.psd|file.ora> [...]");
        return ExitCode::from(2);
    }

    for path in paths {
        let started = Instant::now();
        let project = match load_project_core_from_path(&path) {
            Ok(project) => project,
            Err(error) => {
                eprintln!("ERROR {}: {error}", path.display());
                return ExitCode::from(1);
            }
        };
        let wall_ms = started.elapsed().as_secs_f64() * 1000.0;
        let mut raw_bytes = 0usize;
        let mut payload_bytes = 0usize;
        for layer in &project.layers {
            if layer.layer_png_bytes.is_some() {
                eprintln!(
                    "ERROR {}: layer {} still has layer_png_bytes",
                    path.display(),
                    layer.id
                );
                return ExitCode::from(1);
            }
            let Some(payload) = layer.raster_payload.as_ref() else {
                eprintln!(
                    "ERROR {}: layer {} missing raster_payload",
                    path.display(),
                    layer.id
                );
                return ExitCode::from(1);
            };
            if payload.rgba_codec != "raw_rgba_lz4" {
                eprintln!(
                    "ERROR {}: layer {} has unexpected codec {}",
                    path.display(),
                    layer.id,
                    payload.rgba_codec
                );
                return ExitCode::from(1);
            }
            raw_bytes += payload.rgba_width as usize * payload.rgba_height as usize * 4;
            payload_bytes += payload.rgba_bytes.len();
        }
        let backend = project.benchmark.as_ref();
        println!(
            "OK path={} format={} size={}x{} layers={} wall_ms={:.1} backend_ms={:.1} decode_ms={:.1} lz4_ms={:.1} raw_mib={:.2} payload_mib={:.2}",
            path.display(),
            backend.map(|b| b.format.as_str()).unwrap_or("unknown"),
            project.width,
            project.height,
            project.layers.len(),
            wall_ms,
            backend.map(|b| b.total_ms).unwrap_or(0.0),
            backend.map(|b| b.layer_decode_ms).unwrap_or(0.0),
            backend.map(|b| b.raster_encode_ms).unwrap_or(0.0),
            raw_bytes as f64 / 1048576.0,
            payload_bytes as f64 / 1048576.0,
        );
    }

    ExitCode::SUCCESS
}
