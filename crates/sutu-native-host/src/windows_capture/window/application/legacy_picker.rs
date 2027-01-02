use super::{Path, Result, StartupSource};
use crate::windows_capture::window::application::startup::LegacyItem;
use std::{
    io::BufReader,
    os::windows::process::CommandExt,
    process::{Command, Stdio},
};
use sutu_native_protocol::{
    read_frame, write_frame, LegacyPickerDecision, LegacyPickerRow, MAX_LEGACY_PICKER_ROWS,
};
use sutu_native_storage::legacy_sutu::{inspect_canvases, LegacyBudget};

/// Metadata inspection before the application owner is created. Even one
/// eligible canvas is explicitly confirmed as a copy, never the whole board.
pub(super) fn choose(path: &Path, panel: &Path, args: &[&str]) -> Result<Option<StartupSource>> {
    let listing = inspect_canvases(path, LegacyBudget::default())?;
    if listing.entries().is_empty() || listing.entries().len() > MAX_LEGACY_PICKER_ROWS {
        return Err(
            "legacy board has no eligible canvases or exceeds the current chooser limit".into(),
        );
    }
    let mut child = Command::new(panel)
        .args(args)
        .creation_flags(0x08000000)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()?;
    let result = (|| -> Result<Option<StartupSource>> {
        let mut input = child
            .stdin
            .take()
            .ok_or("legacy picker has no request pipe")?;
        for (i, row) in listing.entries().iter().enumerate() {
            // Bound display length and remove controls. The opaque stable ID,
            // not a clipped label, is returned when the user selects a row.
            let name: String = row
                .name
                .chars()
                .filter(|c| !c.is_control())
                .take(100)
                .collect();
            let label = format!(
                "{} · {} · {}×{} · {}dpi · {} layers",
                i + 1,
                name,
                row.size.width(),
                row.size.height(),
                row.dpi,
                row.layer_count
            );
            write_frame(
                &mut input,
                &LegacyPickerRow {
                    item_id: row.item_id.clone(),
                    label,
                },
            )?;
        }
        drop(input);
        let mut reader = BufReader::new(
            child
                .stdout
                .take()
                .ok_or("legacy picker has no reply pipe")?,
        );
        let decision = read_frame::<LegacyPickerDecision>(&mut reader)?
            .ok_or("legacy picker sent no decision")?;
        let source = match decision {
            LegacyPickerDecision::Cancel {} => None,
            LegacyPickerDecision::Select { item_id } => Some(StartupSource::LegacySutu {
                path: path.to_path_buf(),
                item: LegacyItem::Bound(listing.select(&item_id)?),
            }),
        };
        if read_frame::<LegacyPickerDecision>(&mut reader)?.is_some() {
            return Err("legacy picker sent more than one decision".into());
        }
        Ok(source)
    })();
    if result.is_err() {
        let _ = child.kill();
    }
    let status = child.wait()?;
    if !status.success() && result.is_ok() {
        return Err("legacy picker failed after decision".into());
    }
    result
}
