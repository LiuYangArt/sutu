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

#[test]
fn sent_message_wakes_waiting_owner_without_another_input() {
    // Actual Win32 message-only window, not a tablet or a visible window.
    let (tx, rx) = mpsc::sync_channel(256);
    let mut ctx = Context::new(
        NativeInputBackend::WinTab,
        NativeBrushMode::Reference,
        true,
        tx,
    );
    unsafe {
        let instance = GetModuleHandleW(None).unwrap();
        let class = w!("SutuOwnerSentMessageTest");
        let wc = WNDCLASSW {
            lpfnWndProc: Some(procedure),
            hInstance: instance.into(),
            lpszClassName: class,
            ..Default::default()
        };
        assert_ne!(RegisterClassW(&wc), 0);
        let hwnd = CreateWindowExW(
            WINDOW_EX_STYLE(0),
            class,
            w!(""),
            WINDOW_STYLE(0),
            0,
            0,
            0,
            0,
            HWND_MESSAGE,
            None,
            instance,
            Some((&mut ctx as *mut Context).cast()),
        );
        assert_ne!(hwnd.0, 0);
        while ctx.recv(&rx).is_some() {}
        ctx.set_waiting_message(true);
        let raw = hwnd.0;
        let sender = std::thread::spawn(move || {
            SendMessageW(HWND(raw), WM_KILLFOCUS, WPARAM(0), LPARAM(0));
            // Fallback ensures an old, broken implementation cannot hang the test.
            PostMessageW(HWND(raw), WM_NULL, WPARAM(0), LPARAM(0)).unwrap();
        });
        let mut msg = MSG::default();
        let status = GetMessageW(&mut msg, None, 0, 0).0;
        ctx.set_waiting_message(false);
        sender.join().unwrap();
        assert!(status > 0);
        assert_eq!(msg.message, OWNER_KICK);
        DispatchMessageW(&msg);
        assert!(matches!(ctx.recv(&rx), Some(Event::Fence(_))));
        assert!(ctx.take_overflow().is_none());
        // Consume the fallback before destroying this test thread's window.
        while PeekMessageW(&mut msg, hwnd, 0, 0, PM_REMOVE).as_bool() {}
        DestroyWindow(hwnd).unwrap();
        UnregisterClassW(class, instance).unwrap();
    }
}

#[test]
fn show_panel_requires_plain_nonrepeat_f5() {
    let plain = crate::KeyModifiers::default();
    assert!(keys::show_panel_key(WPARAM(0x74), LPARAM(0), plain));
    assert!(!keys::show_panel_key(WPARAM(0x74), LPARAM(1 << 30), plain));
    assert!(!keys::show_panel_key(WPARAM(0x75), LPARAM(0), plain));
    for mods in [
        crate::KeyModifiers {
            control: true,
            ..plain
        },
        crate::KeyModifiers {
            shift: true,
            ..plain
        },
        crate::KeyModifiers { alt: true, ..plain },
        crate::KeyModifiers {
            system: true,
            ..plain
        },
    ] {
        assert!(!keys::show_panel_key(WPARAM(0x74), LPARAM(0), mods));
    }
}
