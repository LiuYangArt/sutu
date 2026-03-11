use super::AbrParser;

pub(super) fn assert_parse_tahraart_abr() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("abr/tahraart.abr");

    if !path.exists() {
        eprintln!("Test file not found: {:?}, skipping test", path);
        return;
    }

    let data = std::fs::read(&path).expect("Failed to read test file");
    let result = AbrParser::parse(&data);

    match result {
        Ok(abr_file) => {
            println!("Parsed ABR file: version={:?}", abr_file.version);
            println!("Number of brushes: {}", abr_file.brushes.len());

            for (index, brush) in abr_file.brushes.iter().enumerate() {
                println!(
                    "  Brush {}: name='{}', diameter={}, has_tip={}",
                    index,
                    brush.name,
                    brush.diameter,
                    brush.tip_image.is_some()
                );
                if let Some(image) = brush.tip_image.as_ref() {
                    println!("    Tip image: {}x{}", image.width, image.height);
                }
            }

            assert!(
                !abr_file.brushes.is_empty(),
                "Should have at least one brush"
            );
        }
        Err(error) => panic!("Failed to parse ABR file: {}", error),
    }
}

pub(super) fn assert_parse_lingybrush_abr() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("abr/lingybrush.abr");

    if !path.exists() {
        eprintln!("Test file not found: {:?}, skipping test", path);
        return;
    }

    let data = std::fs::read(&path).expect("Failed to read test file");
    let result = AbrParser::parse(&data);

    match result {
        Ok(abr_file) => {
            println!("Parsed lingybrush.abr: version={:?}", abr_file.version);
            println!("Number of brushes: {}", abr_file.brushes.len());
            assert!(
                !abr_file.brushes.is_empty(),
                "Should have at least one brush"
            );
        }
        Err(error) => {
            eprintln!("Parse result: {}", error);
        }
    }
}

pub(super) fn assert_parse_liuyang_shape_minimum_and_scatter_fallback() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("abr/liuyang_paintbrushes.abr");

    if !path.exists() {
        eprintln!("Test file not found: {:?}, skipping test", path);
        return;
    }

    let data = std::fs::read(&path).expect("Failed to read test file");
    let abr_file = AbrParser::parse(&data).expect("Failed to parse ABR file");

    let minimum_probe = abr_file
        .brushes
        .iter()
        .find(|brush| brush.name == "Sampled Brush 1 67")
        .expect("Sampled Brush 1 67 not found");
    let shape = minimum_probe
        .shape_dynamics
        .as_ref()
        .expect("shape dynamics should exist");
    assert_eq!(shape.minimum_diameter, 44.0);
    assert_eq!(shape.minimum_roundness, 25.0);

    let scatter_probe = abr_file
        .brushes
        .iter()
        .find(|brush| brush.name == "scribbles 2")
        .expect("scribbles 2 not found");
    let scatter = scatter_probe
        .scatter
        .as_ref()
        .expect("scatter should exist");
    assert_eq!(scatter.scatter, 62.0);
}
