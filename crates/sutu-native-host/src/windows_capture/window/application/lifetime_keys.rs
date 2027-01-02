//! Window-local modifier and shortcut decoding.
use super::{LPARAM, WPARAM};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetKeyState, VK_CONTROL, VK_LWIN, VK_MENU, VK_RWIN, VK_SHIFT, VK_SPACE,
};
pub(crate) fn gradient_shift_pressed() -> bool {
    key_modifiers().shift
}
pub(crate) fn selection_modifiers() -> (bool, bool) {
    let mods = key_modifiers();
    (mods.shift, mods.control)
}
pub(crate) fn pan_key_pressed() -> bool {
    unsafe { GetKeyState(i32::from(VK_SPACE.0)) < 0 }
}

pub(crate) fn canvas_key(wparam: WPARAM, lparam: LPARAM) -> Option<crate::CanvasCommand> {
    use crate::{CanvasCommand, CanvasKey};
    let key = match wparam.0 {
        0x41 => CanvasKey::A,
        0x42 => CanvasKey::B,
        0x45 => CanvasKey::E,
        0x47 => CanvasKey::G,
        0x49 => CanvasKey::I,
        0x44 => CanvasKey::D,
        0x4D => CanvasKey::M,
        0x53 => CanvasKey::S,
        0x54 => CanvasKey::T,
        0x56 => CanvasKey::V,
        0x59 => CanvasKey::Y,
        0x5A => CanvasKey::Z,
        0x2E => CanvasKey::Delete,
        _ => return None,
    };
    CanvasCommand::resolve(key, key_modifiers(), lparam.0 & (1 << 30) != 0)
}
pub(crate) fn key_modifiers() -> crate::KeyModifiers {
    let down = |v: windows::Win32::UI::Input::KeyboardAndMouse::VIRTUAL_KEY| unsafe {
        GetKeyState(i32::from(v.0)) < 0
    };
    crate::KeyModifiers {
        control: down(VK_CONTROL),
        shift: down(VK_SHIFT),
        alt: down(VK_MENU),
        system: down(VK_LWIN) || down(VK_RWIN),
    }
}
#[cfg(feature = "gpu-psd-copy")]
pub(crate) fn save_as_key(wparam: WPARAM, lparam: LPARAM, mods: crate::KeyModifiers) -> bool {
    mods.shift && save_chord(wparam, lparam, mods)
}
#[cfg(feature = "gpu-psd-copy")]
pub(crate) fn save_key(wparam: WPARAM, lparam: LPARAM, mods: crate::KeyModifiers) -> bool {
    !mods.shift && save_chord(wparam, lparam, mods)
}
#[cfg(feature = "gpu-psd-copy")]
fn save_chord(wparam: WPARAM, lparam: LPARAM, mods: crate::KeyModifiers) -> bool {
    wparam.0 == 0x53 && lparam.0 & (1 << 30) == 0 && mods.control && !mods.alt && !mods.system
}

pub(crate) fn show_panel_key(wparam: WPARAM, lparam: LPARAM, mods: crate::KeyModifiers) -> bool {
    // F5 is the existing brush-settings shortcut. In the independent native
    // panel prototype it restores the closed tools group, not another instance.
    wparam.0 == 0x74
        && lparam.0 & (1 << 30) == 0
        && !mods.control
        && !mods.shift
        && !mods.alt
        && !mods.system
}

pub(crate) fn pick_key_pressed() -> bool {
    let mods = key_modifiers();
    mods.alt && !mods.control && !mods.system
}
