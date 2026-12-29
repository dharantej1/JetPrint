fn main() {
    #[cfg(target_os = "macos")]
    {
        println!("cargo:rerun-if-changed=src/macos_print.m");
        println!("cargo:rustc-link-lib=framework=ApplicationServices");
        cc::Build::new()
            .file("src/macos_print.m")
            .flag("-fobjc-arc")
            .compile("macos_print");
        println!("cargo:rustc-link-lib=framework=Cocoa");
        println!("cargo:rustc-link-lib=framework=PDFKit");
    }

    tauri_build::build();
}
