fn main() {
    #[cfg(target_os = "macos")]
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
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
        println!("cargo:rerun-if-changed=src/macos_default_mail.m");
        cc::Build::new()
            .file("src/macos_default_mail.m")
            .flag("-fobjc-arc")
            .compile("hearth_macos_default_mail");
        println!("cargo:rerun-if-changed=src/macos_image.m");
        cc::Build::new()
            .file("src/macos_image.m")
            .flag("-fobjc-arc")
            .compile("hearth_macos_image");
        println!("cargo:rerun-if-changed=src/macos_send_helper.m");
        cc::Build::new()
            .file("src/macos_send_helper.m")
            .flag("-fobjc-arc")
            .compile("hearth_macos_send_helper");
        println!("cargo:rerun-if-changed=src/macos_window_drag.m");
        cc::Build::new()
            .file("src/macos_window_drag.m")
            .flag("-fobjc-arc")
            .compile("hearth_macos_window_drag");
        println!("cargo:rustc-link-lib=framework=UserNotifications");
        println!("cargo:rustc-link-lib=framework=Contacts");
        println!("cargo:rustc-link-lib=framework=CoreServices");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=ImageIO");
        println!("cargo:rustc-link-lib=framework=CoreGraphics");
        println!("cargo:rustc-link-lib=framework=CoreFoundation");
        println!("cargo:rustc-link-lib=framework=ServiceManagement");
        println!("cargo:rustc-link-lib=framework=Network");
        // Objective-C `@available(...)` checks emit `___isPlatformVersionAtLeast` from clang's
        // runtime library, which rustc's `-nodefaultlibs` omits under ThinLTO when
        // `MACOSX_DEPLOYMENT_TARGET` is lower than the guarded API version.
        if let Ok(output) = std::process::Command::new("clang")
            .arg("--print-resource-dir")
            .output()
        {
            if output.status.success() {
                let resource_dir = String::from_utf8_lossy(&output.stdout).trim().to_string();
                let darwin_lib_dir = std::path::Path::new(&resource_dir).join("lib/darwin");
                if darwin_lib_dir.join("libclang_rt.osx.a").exists() {
                    println!("cargo:rustc-link-search=native={}", darwin_lib_dir.display());
                    println!("cargo:rustc-link-lib=static=clang_rt.osx");
                }
            }
        }
    }
    tauri_build::build();
}
