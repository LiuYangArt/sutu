
use super::*;
#[cfg(feature = "gpu-psd-copy")]
#[test]
fn save_as_requires_exact_nonrepeat_ctrl_shift_s() {
    let mods = crate::KeyModifiers {
        control: true,
        shift: true,
        ..Default::default()
    };
    assert!(save_as_key(WPARAM(0x53), LPARAM(0), mods));
    assert!(!save_key(WPARAM(0x53), LPARAM(0), mods));
    let plain = crate::KeyModifiers {
        shift: false,
        ..mods
    };
    assert!(save_key(WPARAM(0x53), LPARAM(0), plain));
    assert!(!save_key(WPARAM(0x53), LPARAM(1 << 30), plain));
    assert!(!save_key(
        WPARAM(0x53),
        LPARAM(0),
        crate::KeyModifiers { alt: true, ..plain }
    ));
    assert!(!save_key(
        WPARAM(0x53),
        LPARAM(0),
        crate::KeyModifiers {
            control: false,
            ..plain
        }
    ));
    assert!(!save_as_key(WPARAM(0x53), LPARAM(1 << 30), mods));
    assert!(!save_as_key(
        WPARAM(0x53),
        LPARAM(0),
        crate::KeyModifiers {
            shift: false,
            ..mods
        }
    ));
    assert!(!save_as_key(
        WPARAM(0x53),
        LPARAM(0),
        crate::KeyModifiers { alt: true, ..mods }
    ));
    assert!(!save_as_key(
        WPARAM(0x53),
        LPARAM(0),
        crate::KeyModifiers {
            system: true,
            ..mods
        }
    ));
    assert!(!save_as_key(WPARAM(0x42), LPARAM(0), mods));
}
#[test]
fn signed_wheel_fields_preserve_negative_monitor_coordinates() {
    let x = -1234i16 as u16;
    let y = -321i16 as u16;
    let signed = -60i16 as u16;
    assert_eq!(
        wheel_fields(
            WPARAM((usize::from(signed) << 16) | 7),
            LPARAM(((u32::from(y) << 16) | u32::from(x)) as isize)
        ),
        ([-1234., -321.], -60)
    );
}
