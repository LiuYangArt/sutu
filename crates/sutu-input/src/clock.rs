//! OS monotonic reference. Keep raw event clocks separate from the V3 wall clock.
#[cfg(target_os = "macos")]
pub fn monotonic_us() -> u64 {
    // SAFETY: CLOCK_UPTIME_RAW shares the uptime domain with NSEvent.timestamp.
    let mut t = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    if unsafe { libc::clock_gettime(libc::CLOCK_UPTIME_RAW, &mut t) } != 0 {
        return 0;
    }
    t.tv_sec as u64 * 1_000_000 + t.tv_nsec as u64 / 1000
}
#[cfg(windows)]
pub fn monotonic_us() -> u64 {
    use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};
    let (mut count, mut hz) = (0, 0);
    // SAFETY: Both functions write to valid, local i64 storage.
    unsafe {
        if QueryPerformanceFrequency(&mut hz).is_err()
            || hz <= 0
            || QueryPerformanceCounter(&mut count).is_err()
        {
            return 0;
        }
    }
    ((count as u128) * 1_000_000 / (hz as u128)) as u64
}
#[cfg(not(any(windows, target_os = "macos")))]
pub fn monotonic_us() -> u64 {
    0
}

/// Bracket the coarse WinTab tick with QPC. AppKit needs no tick conversion.
pub fn calibration_sample() -> [u64; 3] {
    let before = monotonic_us();
    #[cfg(windows)]
    let ticks = unsafe { windows::Win32::System::SystemInformation::GetTickCount64() } * 1000;
    #[cfg(not(windows))]
    let ticks = before;
    [before, ticks, monotonic_us()]
}

#[cfg(any(test, windows))]
fn extend_tick(raw: u32, now: u64) -> Option<u64> {
    let age = (now as u32).wrapping_sub(raw);
    if age > 60_000 {
        return None;
    }
    now.checked_sub(age as u64)?.checked_mul(1000)
}
#[cfg(windows)]
pub fn packet_ticks_us(raw: u32) -> Option<u64> {
    // WinTab pkTime is a wrapping millisecond tick, not QPC.
    extend_tick(raw, unsafe {
        windows::Win32::System::SystemInformation::GetTickCount64()
    })
}
#[test]
fn accepts_recent_packets_across_wrap_only() {
    assert_eq!(
        extend_tick(u32::MAX, (1 << 32) + 3),
        Some(u32::MAX as u64 * 1000)
    );
    assert_eq!(extend_tick(200, 100), None);
    assert_eq!(extend_tick(10, 70000), None);
}
