use std::path::Path;
use std::process::Command;

pub fn try_launch_blender(blender_path: Option<&str>, port: u16) -> Result<(), String> {
    let Some(path) = blender_path else {
        return Err("Blender path is not configured".to_string());
    };

    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("Blender path is empty".to_string());
    }

    if !Path::new(trimmed).exists() {
        return Err(format!("Blender executable not found: {trimmed}"));
    }

    let mut command = Command::new(trimmed);
    command.env("SUTU_BRIDGE_PORT", port.to_string());
    command
        .spawn()
        .map_err(|error| format!("failed to launch Blender: {error}"))?;
    Ok(())
}
