use serde::{Deserialize, Serialize};

/// Startup metadata only: no source path, pixels or file authority.
pub const MAX_LEGACY_PICKER_ROWS: usize = 256;
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LegacyPickerRow {
    pub item_id: String,
    pub label: String,
}
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum LegacyPickerDecision {
    Select { item_id: String },
    Cancel {},
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stable_id_not_path_and_strict_wire() {
        let selection = LegacyPickerDecision::Select {
            item_id: "item_second".to_owned(),
        };
        let mut bytes = Vec::new();
        crate::write_frame(&mut bytes, &selection).unwrap();
        assert_eq!(
            crate::read_frame::<LegacyPickerDecision>(&mut std::io::Cursor::new(bytes)).unwrap(),
            Some(selection)
        );
        for json in [
            r#"{"action":"select","item_id":"item_second","path":"not permitted"}"#,
            r#"{"action":"cancel","path":"not permitted"}"#,
            r#"{"action":"select","index":1}"#,
        ] {
            assert!(serde_json::from_str::<LegacyPickerDecision>(json).is_err());
        }
    }
}
