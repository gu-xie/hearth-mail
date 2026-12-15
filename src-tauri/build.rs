fn main() {
    #[cfg(target_os = "macos")]
    {
        println!("cargo:rerun-if-changed=src/macos_notifications.m");
        cc::Build::new()
            .file("src/macos_notifications.m")
            .flag("-fobjc-arc")
            .compile("hearth_macos_notifications");
        println!("cargo:rerun-if-changed=src/macos_contacts.m");
        cc::Build::new()
            .file("src/macos_contacts.m")
            .flag("-fobjc-arc")
            .compile("hearth_macos_contacts");
        println!("cargo:rerun-if-changed=src/macos_wake.m");
        cc::Build::new()
            .file("src/macos_wake.m")
            .flag("-fobjc-arc")
            .compile("hearth_macos_wake");
        println!("cargo:rustc-link-lib=framework=UserNotifications");
        println!("cargo:rustc-link-lib=framework=Contacts");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=Foundation");
    }
    tauri_build::build();
}
