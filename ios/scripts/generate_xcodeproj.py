#!/usr/bin/env python3
"""Deterministic Xcode project generator for Hearth Mail iOS.

Scans Swift sources in the Sources, Tests and UITests directories
and generates `ios/HearthMail/HearthMail.xcodeproj/project.pbxproj` and a shared
`HearthMail.xcscheme`. Re-run after adding or removing Swift files.
"""

from __future__ import annotations

import hashlib
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PROJECT_DIR = ROOT / "HearthMail"
SOURCES_DIR = PROJECT_DIR / "Sources"
TESTS_DIR = PROJECT_DIR / "Tests"
XCODEPROJ_DIR = PROJECT_DIR / "HearthMail.xcodeproj"
SCHEMES_DIR = XCODEPROJ_DIR / "xcshareddata" / "xcschemes"


def stable_id(seed: str) -> str:
    return hashlib.sha256(seed.encode("utf-8")).hexdigest()[:24].upper()


def collect_swift_files(base: Path) -> list[Path]:
    if not base.exists():
        return []
    return sorted(p.relative_to(PROJECT_DIR) for p in base.rglob("*.swift"))


def pbx_quote(value: str) -> str:
    if all(c.isalnum() or c in "._/" for c in value) and value:
        return value
    escaped = value.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


def build_group_tree(
    rel_paths: list[Path],
    root_name: str,
    file_ref_ids: dict[Path, str],
) -> tuple[str, list[str]]:
    """Build nested PBXGroup objects for a directory tree."""
    tree: dict = {}
    for rel in rel_paths:
        parts = rel.parts
        # Skip leading folder name if it matches root_name
        subparts = parts[1:] if parts and parts[0] == root_name else parts
        node = tree
        for part in subparts[:-1]:
            node = node.setdefault(part, {})
        node.setdefault("__files__", []).append(rel)

    groups_out: list[str] = []

    def emit_group(name: str, path_prefix: str, node: dict) -> str:
        gid = stable_id(f"group:{path_prefix}")
        children: list[tuple[str, str]] = []
        for sub_name in sorted(k for k in node.keys() if k != "__files__"):
            sub_id = emit_group(sub_name, f"{path_prefix}/{sub_name}", node[sub_name])
            children.append((sub_id, sub_name))
        for rel in sorted(node.get("__files__", [])):
            children.append((file_ref_ids[rel], rel.name))

        children_lines = "\n".join(
            f"\t\t\t\t{cid} /* {cname} */," for cid, cname in children
        )
        groups_out.append(
            f"\t\t{gid} /* {name} */ = {{\n"
            f"\t\t\tisa = PBXGroup;\n"
            f"\t\t\tchildren = (\n"
            f"{children_lines}\n"
            f"\t\t\t);\n"
            f"\t\t\tname = {pbx_quote(name)};\n"
            f"\t\t\tsourceTree = \"<group>\";\n"
            f"\t\t}};"
        )
        return gid

    root_id = emit_group(root_name, root_name, tree)
    return root_id, groups_out


def generate() -> None:
    source_files = collect_swift_files(SOURCES_DIR)
    test_files = collect_swift_files(TESTS_DIR)

    ui_files = collect_swift_files(PROJECT_DIR / "UITests")
    ui_target = stable_id("target:HearthMailUITests")
    ui_product = stable_id("product:HearthMailUITests.xctest")
    ui_sources = stable_id("phase:ui:sources")
    ui_config = stable_id("cfglist:ui")
    ui_debug = stable_id("cfg:ui:Debug")
    ui_release = stable_id("cfg:ui:Release")
    ui_dep = stable_id("dep:HearthMailUITests->HearthMail")

    # Fixed deterministic IDs
    project_id = stable_id("project:HearthMail")
    main_group_id = stable_id("group:main")
    products_group_id = stable_id("group:Products")

    app_product_id = stable_id("product:HearthMail.app")
    test_product_id = stable_id("product:HearthMailTests.xctest")

    app_target_id = stable_id("target:HearthMail")
    test_target_id = stable_id("target:HearthMailTests")
    test_dep_id = stable_id("dep:HearthMailTests->HearthMail")
    test_proxy_id = stable_id("proxy:HearthMailTests->HearthMail")

    app_sources_phase_id = stable_id("phase:app:sources")
    app_frameworks_phase_id = stable_id("phase:app:frameworks")
    app_resources_phase_id = stable_id("phase:app:resources")

    test_sources_phase_id = stable_id("phase:test:sources")
    test_frameworks_phase_id = stable_id("phase:test:frameworks")
    test_resources_phase_id = stable_id("phase:test:resources")

    proj_cfg_list_id = stable_id("cfglist:project")
    proj_debug_id = stable_id("cfg:project:Debug")
    proj_release_id = stable_id("cfg:project:Release")

    app_cfg_list_id = stable_id("cfglist:app")
    app_debug_id = stable_id("cfg:app:Debug")
    app_release_id = stable_id("cfg:app:Release")

    test_cfg_list_id = stable_id("cfglist:test")
    test_debug_id = stable_id("cfg:test:Debug")
    test_release_id = stable_id("cfg:test:Release")

    file_ref_ids: dict[Path, str] = {}
    build_file_ids: dict[Path, str] = {}

    for rel in source_files + test_files + ui_files:
        key = rel.as_posix()
        file_ref_ids[rel] = stable_id(f"fileref:{key}")
        build_file_ids[rel] = stable_id(f"buildfile:{key}")

    sources_group_id, source_groups = build_group_tree(source_files, "Sources", file_ref_ids)
    tests_group_id, test_groups = build_group_tree(test_files, "Tests", file_ref_ids)

    ui_group, ui_groups = build_group_tree(ui_files, "UITests", file_ref_ids)
    pbx_build_files: list[str] = []
    for rel in source_files + test_files + ui_files:
        bf_id = build_file_ids[rel]
        fr_id = file_ref_ids[rel]
        pbx_build_files.append(
            f"\t\t{bf_id} /* {rel.name} in Sources */ = {{isa = PBXBuildFile; fileRef = {fr_id} /* {rel.name} */; }};"
        )

    pbx_file_refs: list[str] = [
        f"\t\t{app_product_id} /* HearthMail.app */ = {{isa = PBXFileReference; explicitFileType = wrapper.application; includeInIndex = 0; path = HearthMail.app; sourceTree = BUILT_PRODUCTS_DIR; }};",
        f"\t\t{test_product_id} /* HearthMailTests.xctest */ = {{isa = PBXFileReference; explicitFileType = wrapper.cfbundle; includeInIndex = 0; path = HearthMailTests.xctest; sourceTree = BUILT_PRODUCTS_DIR; }};",
    ]
    for rel in source_files + test_files + ui_files:
        fr_id = file_ref_ids[rel]
        pbx_file_refs.append(
            f"\t\t{fr_id} /* {rel.name} */ = {{isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = {pbx_quote(rel.as_posix())}; sourceTree = SOURCE_ROOT; }};"
        )

    pbx_file_refs.append(
        f"\t\t{ui_product} /* HearthMailUITests.xctest */ = {{isa = PBXFileReference; explicitFileType = wrapper.cfbundle; includeInIndex = 0; path = HearthMailUITests.xctest; sourceTree = BUILT_PRODUCTS_DIR; }};"
    )
    ui_build_files = "\n".join(
        f"\t\t\t\t{build_file_ids[rel]} /* {rel.name} in Sources */," for rel in ui_files
    )
    google = stable_id("package:GoogleSignIn-iOS")
    google_products, google_builds, google_deps = [], [], []
    for name in ("GoogleSignIn", "GoogleSignInSwift"):
        product, build = stable_id(f"package-product:{name}"), stable_id(f"build:{name}")
        pbx_build_files.append(
            f"\t\t{build} /* {name} in Frameworks */ = {{isa = PBXBuildFile; productRef = {product}; }};"
        )
        google_builds.append(f"\t\t\t\t{build} /* {name} in Frameworks */,")
        google_products.append(f"\t\t\t\t{product} /* {name} */,")
        google_deps.append(
            f"\t\t{product} /* {name} */ = {{isa = XCSwiftPackageProductDependency; package = {google}; productName = {name}; }};"
        )
    resources = {
        "Assets.xcassets": "folder.assetcatalog",
        "PrivacyInfo.xcprivacy": "text.xml",
    }
    resource_refs, resource_build_files = [], []
    for name, kind in resources.items():
        ref, build = stable_id(f"fileref:{name}"), stable_id(f"buildfile:{name}")
        pbx_file_refs.append(
            f"\t\t{ref} /* {name} */ = {{isa = PBXFileReference; lastKnownFileType = {kind}; path = {name}; sourceTree = SOURCE_ROOT; }};"
        )
        pbx_build_files.append(
            f"\t\t{build} /* {name} in Resources */ = {{isa = PBXBuildFile; fileRef = {ref} /* {name} */; }};"
        )
        resource_refs.append(f"\t\t\t\t{ref} /* {name} */,")
        resource_build_files.append(f"\t\t\t\t{build} /* {name} in Resources */,")

    app_build_files_str = "\n".join(
        f"\t\t\t\t{build_file_ids[rel]} /* {rel.name} in Sources */," for rel in source_files
    )
    test_build_files_str = "\n".join(
        f"\t\t\t\t{build_file_ids[rel]} /* {rel.name} in Sources */," for rel in test_files
    )

    all_groups = (
        f"\t\t{main_group_id} = {{\n"
        f"\t\t\tisa = PBXGroup;\n"
        f"\t\t\tchildren = (\n"
        f"{chr(10).join(resource_refs)}\n"
        f"\t\t\t\t{sources_group_id} /* Sources */,\n"
        f"\t\t\t\t{ui_group} /* UITests */,\n"
        f"\t\t\t\t{tests_group_id} /* Tests */,\n"
        f"\t\t\t\t{products_group_id} /* Products */,\n"
        f"\t\t\t);\n"
        f"\t\t\tsourceTree = \"<group>\";\n"
        f"\t\t}};\n"
        f"\t\t{products_group_id} /* Products */ = {{\n"
        f"\t\t\tisa = PBXGroup;\n"
        f"\t\t\tchildren = (\n"
        f"\t\t\t\t{app_product_id} /* HearthMail.app */,\n"
        f"\t\t\t\t{ui_product} /* HearthMailUITests.xctest */,\n"
        f"\t\t\t\t{test_product_id} /* HearthMailTests.xctest */,\n"
        f"\t\t\t);\n"
        f"\t\t\tname = Products;\n"
        f"\t\t\tsourceTree = \"<group>\";\n"
        f"\t\t}};\n"
        + "\n".join(source_groups + test_groups + ui_groups)
    )

    def ui_settings(identifier: str, name: str) -> str:
        return f"""\t\t{identifier} /* {name} */ = {{
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {{
\t\t\t\tGENERATE_INFOPLIST_FILE = YES;
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = com.hearthmail.ios.uitests;
\t\t\t\tPRODUCT_NAME = "$(TARGET_NAME)";
\t\t\t\tTEST_TARGET_NAME = HearthMail;
\t\t\t}};
\t\t\tname = {name};
\t\t}};"""

    pbxproj = f"""// !$*UTF8*$!
{{
\tarchiveVersion = 1;
\tclasses = {{
\t}};
\tobjectVersion = 56;
\tobjects = {{

/* Begin XCRemoteSwiftPackageReference section */
\t\t{google} /* GoogleSignIn-iOS */ = {{
\t\t\tisa = XCRemoteSwiftPackageReference;
\t\t\trepositoryURL = "https://github.com/google/GoogleSignIn-iOS.git";
\t\t\trequirement = {{kind = exactVersion; version = 10.1.0; }};
\t\t}};
/* End XCRemoteSwiftPackageReference section */

/* Begin XCSwiftPackageProductDependency section */
{chr(10).join(google_deps)}
/* End XCSwiftPackageProductDependency section */

/* Begin PBXBuildFile section */
{chr(10).join(pbx_build_files)}
/* End PBXBuildFile section */

/* Begin PBXContainerItemProxy section */
\t\t{test_proxy_id} /* PBXContainerItemProxy */ = {{
\t\t\tisa = PBXContainerItemProxy;
\t\t\tcontainerPortal = {project_id} /* Project object */;
\t\t\tproxyType = 1;
\t\t\tremoteGlobalIDString = {app_target_id};
\t\t\tremoteInfo = HearthMail;
\t\t}};
/* End PBXContainerItemProxy section */

/* Begin PBXFileReference section */
{chr(10).join(pbx_file_refs)}
/* End PBXFileReference section */

/* Begin PBXFrameworksBuildPhase section */
\t\t{app_frameworks_phase_id} /* Frameworks */ = {{
\t\t\tisa = PBXFrameworksBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
{chr(10).join(google_builds)}
\t\t\t);
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
\t\t{test_frameworks_phase_id} /* Frameworks */ = {{
\t\t\tisa = PBXFrameworksBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
\t\t\t);
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
/* End PBXFrameworksBuildPhase section */

/* Begin PBXGroup section */
{all_groups}
/* End PBXGroup section */

/* Begin PBXNativeTarget section */
\t\t{app_target_id} /* HearthMail */ = {{
\t\t\tisa = PBXNativeTarget;
\t\t\tbuildConfigurationList = {app_cfg_list_id} /* Build configuration list for PBXNativeTarget "HearthMail" */;
\t\t\tbuildPhases = (
\t\t\t\t{app_sources_phase_id} /* Sources */,
\t\t\t\t{app_frameworks_phase_id} /* Frameworks */,
\t\t\t\t{app_resources_phase_id} /* Resources */,
\t\t\t);
\t\t\tbuildRules = (
\t\t\t);
\t\t\tdependencies = (
\t\t\t);
\t\t\tname = HearthMail;
\t\t\tpackageProductDependencies = (
{chr(10).join(google_products)}
\t\t\t);
\t\t\tproductName = HearthMail;
\t\t\tproductReference = {app_product_id} /* HearthMail.app */;
\t\t\tproductType = "com.apple.product-type.application";
\t\t}};
\t\t{test_target_id} /* HearthMailTests */ = {{
\t\t\tisa = PBXNativeTarget;
\t\t\tbuildConfigurationList = {test_cfg_list_id} /* Build configuration list for PBXNativeTarget "HearthMailTests" */;
\t\t\tbuildPhases = (
\t\t\t\t{test_sources_phase_id} /* Sources */,
\t\t\t\t{test_frameworks_phase_id} /* Frameworks */,
\t\t\t\t{test_resources_phase_id} /* Resources */,
\t\t\t);
\t\t\tbuildRules = (
\t\t\t);
\t\t\tdependencies = (
\t\t\t\t{test_dep_id} /* PBXTargetDependency */,
\t\t\t);
\t\t\tname = HearthMailTests;
\t\t\tproductName = HearthMailTests;
\t\t\tproductReference = {test_product_id} /* HearthMailTests.xctest */;
\t\t\tproductType = "com.apple.product-type.bundle.unit-test";
\t\t}};
\t\t{ui_target} /* HearthMailUITests */ = {{
\t\t\tisa = PBXNativeTarget;
\t\t\tbuildConfigurationList = {ui_config};
\t\t\tbuildPhases = ({ui_sources},);
\t\t\tbuildRules = ();
\t\t\tdependencies = ({ui_dep},);
\t\t\tname = HearthMailUITests;
\t\t\tproductName = HearthMailUITests;
\t\t\tproductReference = {ui_product};
\t\t\tproductType = "com.apple.product-type.bundle.ui-testing";
\t\t}};
/* End PBXNativeTarget section */

/* Begin PBXProject section */
\t\t{project_id} /* Project object */ = {{
\t\t\tisa = PBXProject;
\t\t\tattributes = {{
\t\t\t\tBuildIndependentTargetsInParallel = 1;
\t\t\t\tLastSwiftUpdateCheck = 1600;
\t\t\t\tLastUpgradeCheck = 1600;
\t\t\t\tTargetAttributes = {{
\t\t\t\t\t{app_target_id} = {{
\t\t\t\t\t\tCreatedOnToolsVersion = 16.0;
\t\t\t\t\t}};
\t\t\t\t\t{ui_target} = {{TestTargetID = {app_target_id}; }};
\t\t\t\t\t{test_target_id} = {{
\t\t\t\t\t\tCreatedOnToolsVersion = 16.0;
\t\t\t\t\t\tTestTargetID = {app_target_id};
\t\t\t\t\t}};
\t\t\t\t}};
\t\t\t}};
\t\t\tbuildConfigurationList = {proj_cfg_list_id} /* Build configuration list for PBXProject "HearthMail" */;
\t\t\tcompatibilityVersion = "Xcode 14.0";
\t\t\tdevelopmentRegion = en;
\t\t\thasScannedForEncodings = 0;
\t\t\tknownRegions = (
\t\t\t\ten,
\t\t\t\tBase,
\t\t\t);
\t\t\tmainGroup = {main_group_id};
\t\t\tproductRefGroup = {products_group_id} /* Products */;
\t\t\tpackageReferences = ({google} /* GoogleSignIn-iOS */,);
\t\t\tprojectDirPath = "";
\t\t\tprojectRoot = "";
\t\t\ttargets = (
\t\t\t\t{app_target_id} /* HearthMail */,
\t\t\t\t{test_target_id} /* HearthMailTests */,
\t\t\t\t{ui_target} /* HearthMailUITests */,
\t\t\t);
\t\t}};
/* End PBXProject section */

/* Begin PBXResourcesBuildPhase section */
\t\t{app_resources_phase_id} /* Resources */ = {{
\t\t\tisa = PBXResourcesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
{chr(10).join(resource_build_files)}
\t\t\t);
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
\t\t{test_resources_phase_id} /* Resources */ = {{
\t\t\tisa = PBXResourcesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
\t\t\t);
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
/* End PBXResourcesBuildPhase section */

/* Begin PBXSourcesBuildPhase section */
\t\t{app_sources_phase_id} /* Sources */ = {{
\t\t\tisa = PBXSourcesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
{app_build_files_str}
\t\t\t);
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
\t\t{test_sources_phase_id} /* Sources */ = {{
\t\t\tisa = PBXSourcesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
{test_build_files_str}
\t\t\t);
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
\t\t{ui_sources} /* Sources */ = {{
\t\t\tisa = PBXSourcesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
{ui_build_files}
\t\t\t);
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
/* End PBXSourcesBuildPhase section */

/* Begin PBXTargetDependency section */
\t\t{test_dep_id} /* PBXTargetDependency */ = {{
\t\t\tisa = PBXTargetDependency;
\t\t\ttarget = {app_target_id} /* HearthMail */;
\t\t\ttargetProxy = {test_proxy_id} /* PBXContainerItemProxy */;
\t\t}};
\t\t{ui_dep} = {{isa = PBXTargetDependency; target = {app_target_id}; }};
/* End PBXTargetDependency section */

/* Begin XCBuildConfiguration section */
\t\t{proj_debug_id} /* Debug */ = {{
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {{
\t\t\t\tALWAYS_SEARCH_USER_PATHS = NO;
\t\t\t\tCLANG_ENABLE_MODULES = YES;
\t\t\t\tCLANG_ENABLE_OBJC_ARC = YES;
\t\t\t\tDEBUG_INFORMATION_FORMAT = dwarf;
\t\t\t\tENABLE_STRICT_OBJC_MSGSEND = YES;
\t\t\t\tENABLE_TESTABILITY = YES;
\t\t\t\tIPHONEOS_DEPLOYMENT_TARGET = 17.0;
\t\t\t\tMTL_ENABLE_DEBUG_INFO = INCLUDE_SOURCE;
\t\t\t\tONLY_ACTIVE_ARCH = YES;
\t\t\t\tSDKROOT = iphoneos;
\t\t\t\tSWIFT_ACTIVE_COMPILATION_CONDITIONS = DEBUG;
\t\t\t\tSWIFT_OPTIMIZATION_LEVEL = "-Onone";
\t\t\t\tSWIFT_TREAT_WARNINGS_AS_ERRORS = YES;
\t\t\t\tSWIFT_VERSION = 5.0;
\t\t\t}};
\t\t\tname = Debug;
\t\t}};
\t\t{proj_release_id} /* Release */ = {{
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {{
\t\t\t\tALWAYS_SEARCH_USER_PATHS = NO;
\t\t\t\tCLANG_ENABLE_MODULES = YES;
\t\t\t\tCLANG_ENABLE_OBJC_ARC = YES;
\t\t\t\tDEBUG_INFORMATION_FORMAT = "dwarf-with-dsym";
\t\t\t\tENABLE_NS_ASSERTIONS = NO;
\t\t\t\tENABLE_STRICT_OBJC_MSGSEND = YES;
\t\t\t\tIPHONEOS_DEPLOYMENT_TARGET = 17.0;
\t\t\t\tSDKROOT = iphoneos;
\t\t\t\tSWIFT_COMPILATION_MODE = wholemodule;
\t\t\t\tSWIFT_OPTIMIZATION_LEVEL = "-O";
\t\t\t\tSWIFT_TREAT_WARNINGS_AS_ERRORS = YES;
\t\t\t\tSWIFT_VERSION = 5.0;
\t\t\t}};
\t\t\tname = Release;
\t\t}};
\t\t{app_debug_id} /* Debug */ = {{
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {{
\t\t\t\tCURRENT_PROJECT_VERSION = 12;
\t\t\t\tGENERATE_INFOPLIST_FILE = YES;
\t\t\t\tASSETCATALOG_COMPILER_APPICON_NAME = AppIcon;
\t\t\t\tCODE_SIGN_STYLE = Automatic;
\t\t\t\tINFOPLIST_KEY_UISupportedInterfaceOrientations_iPad = "UIInterfaceOrientationPortrait UIInterfaceOrientationPortraitUpsideDown UIInterfaceOrientationLandscapeLeft UIInterfaceOrientationLandscapeRight";
\t\t\t\tINFOPLIST_KEY_CFBundleDisplayName = "Hearth Mail";
\t\t\t\tINFOPLIST_KEY_UIApplicationSceneManifest_Generation = YES;
\t\t\t\tINFOPLIST_KEY_UIApplicationSupportsIndirectInputEvents = YES;
\t\t\t\tINFOPLIST_KEY_UILaunchScreen_Generation = YES;
\t\t\t\tINFOPLIST_KEY_ITSAppUsesNonExemptEncryption = NO;
\t\t\t\tINFOPLIST_KEY_UISupportedInterfaceOrientations = "UIInterfaceOrientationPortrait UIInterfaceOrientationLandscapeLeft UIInterfaceOrientationLandscapeRight";
\t\t\t\tLD_RUNPATH_SEARCH_PATHS = (
\t\t\t\t\t"$(inherited)",
\t\t\t\t\t"@executable_path/Frameworks",
\t\t\t\t);
\t\t\t\tMARKETING_VERSION = 0.1.0;
\t\t\t\tINFOPLIST_FILE = Info.plist;
\t\t\t\tHEARTH_IOS_GOOGLE_PREFIX = unconfigured;
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = com.hearthmail.ios;
\t\t\t\tPRODUCT_NAME = "$(TARGET_NAME)";
\t\t\t\tSUPPORTED_PLATFORMS = "iphoneos iphonesimulator";
\t\t\t\tSWIFT_EMIT_LOC_STRINGS = YES;
\t\t\t\tTARGETED_DEVICE_FAMILY = "1,2";
\t\t\t}};
\t\t\tname = Debug;
\t\t}};
\t\t{app_release_id} /* Release */ = {{
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {{
\t\t\t\tCURRENT_PROJECT_VERSION = 12;
\t\t\t\tGENERATE_INFOPLIST_FILE = YES;
\t\t\t\tASSETCATALOG_COMPILER_APPICON_NAME = AppIcon;
\t\t\t\tCODE_SIGN_STYLE = Automatic;
\t\t\t\tINFOPLIST_KEY_UISupportedInterfaceOrientations_iPad = "UIInterfaceOrientationPortrait UIInterfaceOrientationPortraitUpsideDown UIInterfaceOrientationLandscapeLeft UIInterfaceOrientationLandscapeRight";
\t\t\t\tINFOPLIST_KEY_CFBundleDisplayName = "Hearth Mail";
\t\t\t\tINFOPLIST_KEY_UIApplicationSceneManifest_Generation = YES;
\t\t\t\tINFOPLIST_KEY_UIApplicationSupportsIndirectInputEvents = YES;
\t\t\t\tINFOPLIST_KEY_UILaunchScreen_Generation = YES;
\t\t\t\tINFOPLIST_KEY_ITSAppUsesNonExemptEncryption = NO;
\t\t\t\tINFOPLIST_KEY_UISupportedInterfaceOrientations = "UIInterfaceOrientationPortrait UIInterfaceOrientationLandscapeLeft UIInterfaceOrientationLandscapeRight";
\t\t\t\tLD_RUNPATH_SEARCH_PATHS = (
\t\t\t\t\t"$(inherited)",
\t\t\t\t\t"@executable_path/Frameworks",
\t\t\t\t);
\t\t\t\tMARKETING_VERSION = 0.1.0;
\t\t\t\tINFOPLIST_FILE = Info.plist;
\t\t\t\tHEARTH_IOS_GOOGLE_PREFIX = unconfigured;
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = com.hearthmail.ios;
\t\t\t\tPRODUCT_NAME = "$(TARGET_NAME)";
\t\t\t\tSUPPORTED_PLATFORMS = "iphoneos iphonesimulator";
\t\t\t\tSWIFT_EMIT_LOC_STRINGS = YES;
\t\t\t\tTARGETED_DEVICE_FAMILY = "1,2";
\t\t\t}};
\t\t\tname = Release;
\t\t}};
\t\t{test_debug_id} /* Debug */ = {{
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {{
\t\t\t\tBUNDLE_LOADER = "$(TEST_HOST)";
\t\t\t\tCURRENT_PROJECT_VERSION = 12;
\t\t\t\tGENERATE_INFOPLIST_FILE = YES;
\t\t\t\tMARKETING_VERSION = 0.1.0;
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = com.hearthmail.ios.tests;
\t\t\t\tPRODUCT_NAME = "$(TARGET_NAME)";
\t\t\t\tSUPPORTED_PLATFORMS = "iphoneos iphonesimulator";
\t\t\t\tTARGETED_DEVICE_FAMILY = "1,2";
\t\t\t\tTEST_HOST = "$(BUILT_PRODUCTS_DIR)/HearthMail.app/$(BUNDLE_EXECUTABLE_FOLDER_PATH)/HearthMail";
\t\t\t}};
\t\t\tname = Debug;
\t\t}};
\t\t{test_release_id} /* Release */ = {{
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {{
\t\t\t\tBUNDLE_LOADER = "$(TEST_HOST)";
\t\t\t\tCURRENT_PROJECT_VERSION = 12;
\t\t\t\tGENERATE_INFOPLIST_FILE = YES;
\t\t\t\tMARKETING_VERSION = 0.1.0;
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = com.hearthmail.ios.tests;
\t\t\t\tPRODUCT_NAME = "$(TARGET_NAME)";
\t\t\t\tSUPPORTED_PLATFORMS = "iphoneos iphonesimulator";
\t\t\t\tTARGETED_DEVICE_FAMILY = "1,2";
\t\t\t\tTEST_HOST = "$(BUILT_PRODUCTS_DIR)/HearthMail.app/$(BUNDLE_EXECUTABLE_FOLDER_PATH)/HearthMail";
\t\t\t}};
\t\t\tname = Release;
\t\t}};
{ui_settings(ui_debug, "Debug")}
{ui_settings(ui_release, "Release")}
/* End XCBuildConfiguration section */

/* Begin XCConfigurationList section */
\t\t{proj_cfg_list_id} /* Build configuration list for PBXProject "HearthMail" */ = {{
\t\t\tisa = XCConfigurationList;
\t\t\tbuildConfigurations = (
\t\t\t\t{proj_debug_id} /* Debug */,
\t\t\t\t{proj_release_id} /* Release */,
\t\t\t);
\t\t\tdefaultConfigurationIsVisible = 0;
\t\t\tdefaultConfigurationName = Release;
\t\t}};
\t\t{app_cfg_list_id} /* Build configuration list for PBXNativeTarget "HearthMail" */ = {{
\t\t\tisa = XCConfigurationList;
\t\t\tbuildConfigurations = (
\t\t\t\t{app_debug_id} /* Debug */,
\t\t\t\t{app_release_id} /* Release */,
\t\t\t);
\t\t\tdefaultConfigurationIsVisible = 0;
\t\t\tdefaultConfigurationName = Release;
\t\t}};
\t\t{test_cfg_list_id} /* Build configuration list for PBXNativeTarget "HearthMailTests" */ = {{
\t\t\tisa = XCConfigurationList;
\t\t\tbuildConfigurations = (
\t\t\t\t{test_debug_id} /* Debug */,
\t\t\t\t{test_release_id} /* Release */,
\t\t\t);
\t\t\tdefaultConfigurationIsVisible = 0;
\t\t\tdefaultConfigurationName = Release;
\t\t}};
\t\t{ui_config} = {{
\t\t\tisa = XCConfigurationList;
\t\t\tbuildConfigurations = ({ui_debug}, {ui_release},);
\t\t\tdefaultConfigurationIsVisible = 0;
\t\t\tdefaultConfigurationName = Release;
\t\t}};
/* End XCConfigurationList section */
\t}};
\trootObject = {project_id} /* Project object */;
}}
"""

    scheme = f"""<?xml version="1.0" encoding="UTF-8"?>
<Scheme
   LastUpgradeVersion = "1600"
   version = "1.7">
   <BuildAction
      parallelizeBuildables = "YES"
      buildImplicitDependencies = "YES">
      <BuildActionEntries>
         <BuildActionEntry
            buildForTesting = "YES"
            buildForRunning = "YES"
            buildForProfiling = "YES"
            buildForArchiving = "YES"
            buildForAnalyzing = "YES">
            <BuildableReference
               BuildableIdentifier = "primary"
               BlueprintIdentifier = "{app_target_id}"
               BuildableName = "HearthMail.app"
               BlueprintName = "HearthMail"
               ReferencedContainer = "container:HearthMail.xcodeproj">
            </BuildableReference>
         </BuildActionEntry>
         <BuildActionEntry
            buildForTesting = "YES"
            buildForRunning = "NO"
            buildForProfiling = "NO"
            buildForArchiving = "NO"
            buildForAnalyzing = "NO">
            <BuildableReference
               BuildableIdentifier = "primary"
               BlueprintIdentifier = "{test_target_id}"
               BuildableName = "HearthMailTests.xctest"
               BlueprintName = "HearthMailTests"
               ReferencedContainer = "container:HearthMail.xcodeproj">
            </BuildableReference>
         </BuildActionEntry>
         <BuildActionEntry
            buildForTesting = "YES"
            buildForRunning = "NO"
            buildForProfiling = "NO"
            buildForArchiving = "NO"
            buildForAnalyzing = "NO">
            <BuildableReference
               BuildableIdentifier = "primary"
               BlueprintIdentifier = "{ui_target}"
               BuildableName = "HearthMailUITests.xctest"
               BlueprintName = "HearthMailUITests"
               ReferencedContainer = "container:HearthMail.xcodeproj">
            </BuildableReference>
         </BuildActionEntry>
      </BuildActionEntries>
   </BuildAction>
   <TestAction
      buildConfiguration = "Debug"
      selectedDebuggerIdentifier = "Xcode.DebuggerFoundation.Debugger.LLDB"
      selectedLauncherIdentifier = "Xcode.DebuggerFoundation.Launcher.LLDB"
      shouldUseLaunchSchemeArgsEnv = "YES">
      <Testables>
         <TestableReference
            skipped = "NO">
            <BuildableReference
               BuildableIdentifier = "primary"
               BlueprintIdentifier = "{test_target_id}"
               BuildableName = "HearthMailTests.xctest"
               BlueprintName = "HearthMailTests"
               ReferencedContainer = "container:HearthMail.xcodeproj">
            </BuildableReference>
         </TestableReference>
         <TestableReference
            skipped = "NO">
            <BuildableReference
               BuildableIdentifier = "primary"
               BlueprintIdentifier = "{ui_target}"
               BuildableName = "HearthMailUITests.xctest"
               BlueprintName = "HearthMailUITests"
               ReferencedContainer = "container:HearthMail.xcodeproj">
            </BuildableReference>
         </TestableReference>
      </Testables>
   </TestAction>
   <LaunchAction
      buildConfiguration = "Debug"
      selectedDebuggerIdentifier = "Xcode.DebuggerFoundation.Debugger.LLDB"
      selectedLauncherIdentifier = "Xcode.DebuggerFoundation.Launcher.LLDB"
      launchStyle = "0"
      useCustomWorkingDirectory = "NO"
      ignoresPersistentStateOnLaunch = "NO"
      debugDocumentVersioning = "YES"
      debugServiceExtension = "internal"
      allowLocationSimulation = "YES">
      <BuildableProductRunnable
         runnableDebuggingMode = "0">
         <BuildableReference
            BuildableIdentifier = "primary"
            BlueprintIdentifier = "{app_target_id}"
            BuildableName = "HearthMail.app"
            BlueprintName = "HearthMail"
            ReferencedContainer = "container:HearthMail.xcodeproj">
         </BuildableReference>
      </BuildableProductRunnable>
   </LaunchAction>
   <ProfileAction
      buildConfiguration = "Release"
      shouldUseLaunchSchemeArgsEnv = "YES"
      savedToolIdentifier = ""
      useCustomWorkingDirectory = "NO"
      debugDocumentVersioning = "YES">
      <BuildableProductRunnable
         runnableDebuggingMode = "0">
         <BuildableReference
            BuildableIdentifier = "primary"
            BlueprintIdentifier = "{app_target_id}"
            BuildableName = "HearthMail.app"
            BlueprintName = "HearthMail"
            ReferencedContainer = "container:HearthMail.xcodeproj">
         </BuildableReference>
      </BuildableProductRunnable>
   </ProfileAction>
   <AnalyzeAction
      buildConfiguration = "Debug">
   </AnalyzeAction>
   <ArchiveAction
      buildConfiguration = "Release"
      revealArchiveInOrganizer = "YES">
   </ArchiveAction>
</Scheme>
"""

    XCODEPROJ_DIR.mkdir(parents=True, exist_ok=True)
    SCHEMES_DIR.mkdir(parents=True, exist_ok=True)

    (XCODEPROJ_DIR / "project.pbxproj").write_text(pbxproj, encoding="utf-8")
    (SCHEMES_DIR / "HearthMail.xcscheme").write_text(scheme, encoding="utf-8")
    print(
        f"Generated {XCODEPROJ_DIR.relative_to(ROOT)} "
        f"({len(source_files)} source files, {len(test_files)} test files, {len(ui_files)} UI test files)"
    )


if __name__ == "__main__":
    generate()
