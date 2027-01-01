fn main() {
    println!("cargo:rerun-if-env-changed=SUTU_NATIVE_PANEL_GENERATION");
    slint_build::compile("ui/panel.slint").expect("compile independent panel");
}
