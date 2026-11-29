fn main() {
    println!("cargo:rerun-if-env-changed=PRISM_DESKTOP_URL");
    tauri_build::build();
}
