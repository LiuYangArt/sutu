use super::*;
impl HiddenProbe {
    pub(super) fn shortcut_ready(
        &mut self,
        owner: &Application,
        hwnd: HWND,
        ctx: &Context,
        has_panel: bool,
        has_export: bool,
        has_save: bool,
    ) -> Result<bool> {
        if self.phase == Probe::Start
            && owner.started
            && !has_panel
            && !has_export
            && !has_save
            && owner.restored.is_none()
            && owner.live.durability().saved.is_none()
            && ctx.backend == NativeInputBackend::Pointer
            && matches!(ctx.brush, NativeBrushMode::Round)
            && self.shortcut_stage < 7
        {
            use sutu_native_protocol::CanvasTool;
            let state = owner.live.state();
            match self.shortcut_stage {
                0 => {
                    post(hwnd, WM_KEYDOWN, 0x45)?;
                    self.shortcut_stage = 5;
                    return Ok(false);
                }
                5 => {
                    if state.tool != CanvasTool::Eraser {
                        return Ok(false);
                    }
                    if state.config_revision != 1
                        || state.doc_revision != 0
                        || state.brush_size != 20
                        || !state.round_brush.is_some_and(|r| r.transparent_erase)
                    {
                        return Err("E did not activate independent transparent eraser".into());
                    }
                    post(hwnd, WM_KEYDOWN, 0x42)?;
                    self.shortcut_stage = 6;
                    return Ok(false);
                }
                6 => {
                    if state.tool != CanvasTool::Brush {
                        return Ok(false);
                    }
                    if state.config_revision != 2
                        || state.doc_revision != 0
                        || !state.round_brush.is_some_and(|r| !r.transparent_erase)
                    {
                        return Err("B did not restore paint profile".into());
                    }
                    self.shortcut_stage = 7;
                    println!("PASS hidden actual HWND WM_KEYDOWN E/B, independent eraser and brush, config rev2, document rev0; posted messages only");
                }
                _ => unreachable!(),
            }
        }
        // Actual HWND key-message adapter proof on the plain, non-imported
        // hidden window. No SendInput/global keyboard state/focus changes.
        if self.phase == Probe::Start
            && owner.started
            && !has_panel
            && !has_export
            && !has_save
            && owner.restored.is_none()
            && owner.live.durability().saved.is_none()
            && ctx.backend == NativeInputBackend::Pointer
            && matches!(ctx.brush, NativeBrushMode::Reference)
            && self.shortcut_stage < 3
        {
            use sutu_native_protocol::CanvasTool;
            use windows::Win32::Foundation::{LPARAM, WPARAM};
            match self.shortcut_stage {
                0 => {
                    post(hwnd, WM_KEYDOWN, 0x4D)?;
                    self.shortcut_stage = 1;
                    return Ok(false);
                }
                1 => {
                    if owner.live.state().tool != CanvasTool::RectangleSelect {
                        return Ok(false);
                    }
                    if owner.live.state().doc_revision != 0
                        || owner.live.state().config_revision != 1
                    {
                        return Err(
                            "M did not select the rectangle tool without editing the document"
                                .into(),
                        );
                    }
                    // Set the repeat bit on a message sent only to this hidden HWND.
                    unsafe {
                        PostMessageW(hwnd, WM_KEYDOWN, WPARAM(0x42), LPARAM(1 << 30))?;
                    }
                    post(hwnd, super::super::lifetime::WAKE, 0)?;
                    self.shortcut_stage = 2;
                    return Ok(false);
                }
                2 => {
                    if owner.live.state().tool != CanvasTool::RectangleSelect
                        || owner.live.state().config_revision != 1
                    {
                        return Err("repeated B changed tool".into());
                    }
                    post(hwnd, WM_KEYDOWN, 0x42)?;
                    self.shortcut_stage = 3;
                    return Ok(false);
                }
                _ => unreachable!(),
            }
        }
        if self.phase == Probe::Start && self.shortcut_stage == 3 {
            if owner.live.state().tool != sutu_native_protocol::CanvasTool::Brush {
                return Ok(false);
            }
            if owner.live.state().doc_revision != 0 || owner.live.state().config_revision != 2 {
                return Err("B did not return to the unchanged brush recipe".into());
            }
            self.shortcut_stage = 4;
            println!("PASS hidden actual HWND WM_KEYDOWN M/B, repeat ignored, config rev2, document rev0; posted messages only");
        }
        Ok(true)
    }
}
