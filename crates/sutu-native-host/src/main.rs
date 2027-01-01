fn main() -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(windows)]
    if std::env::args().nth(1).as_deref() == Some("--hidden-message-probe") {
        sutu_native_host::windows_capture::run_hidden_message_probe()
            .map_err(std::io::Error::other)?;
        println!("native Win32 message dispatch: passed (no physical pen)");
        return Ok(());
    }
    Err("Only --hidden-message-probe is supported in this native milestone".into())
}
