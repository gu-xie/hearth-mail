import SwiftUI
import UIKit
import XCTest
@testable import HearthMail

/// Drive the real adaptive root through width changes inside the simulator.
/// The separate UI suite checks the hardware safe area on an active cover display.
@MainActor
final class AdaptiveWorkspaceTests: XCTestCase {
    func testResizingTheLiveRootPreservesReaderAndCalendar() async throws {
        let store = HearthAppStore()
        let open = CGSize(width: 669, height: 951)
        let cover = CGSize(width: 466, height: 678)
        let landscape = CGSize(width: 951, height: 669)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let container = UIViewController()
        window.rootViewController = container
        window.isHidden = false
        defer { window.isHidden = true }

        // Keep the size class fixed so the root has to respond to its measured
        // width. A real cover cutout is outside the scope of this size test.
        let host = UIHostingController(rootView: RootNavigationView()
            .environmentObject(store)
            .applyHearthTheme()
            .environment(\.horizontalSizeClass, .compact))
        host.overrideUserInterfaceStyle = .light
        host.safeAreaRegions = []
        container.addChild(host)
        host.view.frame = CGRect(origin: .zero, size: open)
        container.view.addSubview(host.view)
        host.didMove(toParent: container)

        func resize(_ size: CGSize, expecting mode: HearthLayoutMode) async throws {
            host.view.frame = CGRect(origin: .zero, size: size)
            host.view.setNeedsLayout()
            host.view.layoutIfNeeded()
            for _ in 0..<50 {
                if store.activeLayoutMode == mode { break }
                try await Task.sleep(for: .milliseconds(40))
            }
            XCTAssertEqual(store.activeLayoutMode, mode)
            XCTAssertEqual(host.view.bounds.size, size)
        }

        func capture(_ name: String) {
            let image = UIGraphicsImageRenderer(size: host.view.bounds.size).image { _ in
                host.view.drawHierarchy(in: host.view.bounds, afterScreenUpdates: true)
            }
            let attachment = XCTAttachment(image: image)
            attachment.name = name
            attachment.lifetime = .keepAlways
            add(attachment)
        }

        try await resize(open, expecting: .duo)
        let thread = try XCTUnwrap(store.selectedThreadId)
        capture("width-669-reader")
        store.isActionMenuOpen = true
        try await resize(cover, expecting: .compact)
        XCTAssertEqual(store.selectedThreadId, thread)
        XCTAssertFalse(store.isActionMenuOpen)
        try await resize(open, expecting: .duo)
        XCTAssertEqual(store.selectedThreadId, thread)
        store.selectPrimaryTab(.calendar)
        store.calendarMode = .threeDays
        store.selectedEventId = store.events(on: store.selectedDate).first?.id
        let event = try XCTUnwrap(store.selectedEventId)
        let date = store.selectedDate
        try await resize(landscape, expecting: .duo)
        capture("width-951-calendar")
        try await resize(cover, expecting: .compact)
        XCTAssertEqual(store.activeTab, .calendar)
        try await resize(open, expecting: .duo)
        XCTAssertEqual(store.selectedDate, date)
        XCTAssertEqual(store.selectedEventId, event)
        capture("width-669-calendar")

        store.selectedThreadId = nil
        store.selectPrimaryTab(.split)
        try await resize(cover, expecting: .compact)
        XCTAssertEqual(store.activeTab, .inbox)
        try await resize(open, expecting: .duo)
        XCTAssertEqual(store.activeTab, .split)
        capture("width-669-split")
    }

    func testOpenAndClosedStatusRail() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let container = UIViewController()
        window.rootViewController = container
        window.isHidden = false
        defer { window.isHidden = true }

        for size in [CGSize(width: 951, height: 669), CGSize(width: 466, height: 678)] {
            let store = HearthAppStore()
            let wide = size.width > 600
            let mode: HearthLayoutMode = wide ? .duo : .compact
            let inset: CGFloat = 84
            let metrics = HearthLayoutMetrics(mode: mode, containerSize: size,
                safeAreaInsets: EdgeInsets(top: 0, leading: 0, bottom: 34, trailing: inset))
            XCTAssertTrue(metrics.hasStatusRail)
            XCTAssertFalse(metrics.sheetMetrics.hasStatusRail)
            XCTAssertEqual(metrics.workspaceWidth, size.width - inset)
            let buttons: CGFloat = wide ? 2 : 4
            let cluster = buttons * HearthLayoutMetrics.railButtonSize +
                (buttons - 1) * HearthLayoutMetrics.railButtonSpacing + (wide ? 0 : 19)
            let firstButtonTop = size.height - 34 - HearthActionButton.bottomInset -
                HearthActionButton.buttonSize - HearthLayoutMetrics.railFlameGap - cluster
            // The active Live Activity + clock extends to 242 pt on the cover.
            XCTAssertGreaterThan(firstButtonTop, 256)
            let host = UIHostingController(rootView: RootNavigationView()
                .environmentObject(store).applyHearthTheme()
                .environment(\.horizontalSizeClass, .compact)
                // The host phone has a top island. A Duo in this posture has only the right inset.
                .ignoresSafeArea(.container, edges: .top))
            host.overrideUserInterfaceStyle = .light
            container.addChild(host)
            host.view.frame = CGRect(origin: .zero, size: size)
            container.view.addSubview(host.view)
            host.didMove(toParent: container)
            host.view.layoutIfNeeded()
            await Task.yield()
            let original = host.view.safeAreaInsets
            host.additionalSafeAreaInsets = UIEdgeInsets(top: -original.top, left: -original.left,
                                                       bottom: 34 - original.bottom, right: inset - original.right)
            store.selectedThreadId = nil
            store.selectPrimaryTab(.inbox)
            for tab in (wide ? [RootTab.inbox, .calendar, .split] : [.inbox]) {
                store.selectPrimaryTab(tab)
                if tab == .split { store.selectedThreadId = nil }
                host.view.setNeedsLayout()
                host.view.layoutIfNeeded()
                try await Task.sleep(for: .milliseconds(380))
                XCTAssertEqual(store.activeLayoutMode, mode)
                XCTAssertEqual(host.view.safeAreaInsets.right, inset, accuracy: 1)
                let image = UIGraphicsImageRenderer(size: size).image { _ in
                    host.view.drawHierarchy(in: host.view.bounds, afterScreenUpdates: true)
                }
                let attachment = XCTAttachment(image: image)
                attachment.name = "connected-rail-\(Int(size.width))-\(tab.rawValue)"
                attachment.lifetime = .keepAlways
                add(attachment)
            }
            host.willMove(toParent: nil)
            host.view.removeFromSuperview()
            host.removeFromParent()
        }
    }

    func testDuoOpenSplitPaneWidthsAndBottomClearance() {
        let duoOpen = CGSize(width: 669, height: 951)
        let metrics = HearthLayoutMetrics(
            mode: .duo,
            containerSize: duoOpen,
            safeAreaInsets: EdgeInsets(top: 0, leading: 0, bottom: 34, trailing: 84)
        )
        XCTAssertTrue(metrics.hasStatusRail)
        XCTAssertFalse(metrics.hasTrailingCoverCutout)
        XCTAssertEqual(metrics.statusRailWidth, 84)
        XCTAssertEqual(metrics.workspaceWidth, 585)
        XCTAssertEqual(metrics.bottomScrollClearance, 24)
        XCTAssertEqual(
            metrics.splitLeftPaneWidth + metrics.paneDividerWidth + metrics.splitRightPaneWidth,
            metrics.workspaceWidth
        )
        XCTAssertGreaterThanOrEqual(metrics.splitLeftPaneWidth, 256)
        XCTAssertGreaterThanOrEqual(metrics.splitRightPaneWidth, 280)
        XCTAssertLessThan(metrics.splitRightPaneWidth, HearthLayoutMetrics.compactReaderPaneThreshold)
        XCTAssertGreaterThanOrEqual(metrics.inboxReaderPaneWidth, 300)

        let phone = HearthLayoutMetrics(mode: .compact, containerSize: CGSize(width: 393, height: 852))
        XCTAssertFalse(phone.hasStatusRail)
        XCTAssertEqual(phone.bottomScrollClearance, 112)
    }

    func testPaletteContrastRatiosMeetWCAGAA() {
        func relativeLuminance(_ hex: UInt32) -> Double {
            func channel(_ shift: UInt32) -> Double {
                let srgb = Double((hex >> shift) & 0xFF) / 255.0
                return srgb <= 0.03928 ? srgb / 12.92 : pow((srgb + 0.055) / 1.055, 2.4)
            }
            return 0.2126 * channel(16) + 0.7152 * channel(8) + 0.0722 * channel(0)
        }
        func contrast(_ a: UInt32, _ b: UInt32) -> Double {
            let l1 = relativeLuminance(a)
            let l2 = relativeLuminance(b)
            return (max(l1, l2) + 0.05) / (min(l1, l2) + 0.05)
        }

        // Light theme borders and ember accent
        XCTAssertGreaterThanOrEqual(contrast(HearthPalette.lightLineHex, 0xFFFFFF), 3.0)
        XCTAssertGreaterThanOrEqual(contrast(HearthPalette.lightLineHex, 0xFAFBFC), 3.0)
        XCTAssertGreaterThanOrEqual(contrast(HearthPalette.lightEmberHex, 0xFFFFFF), 4.5)
        XCTAssertGreaterThanOrEqual(contrast(HearthPalette.lightEmberHex, 0xFAFBFC), 4.5)
        XCTAssertGreaterThanOrEqual(contrast(HearthPalette.lightEmberHex, 0xE9ECF0), 4.5)

        // Dark theme borders, chip separation, muted text, and ember accent
        XCTAssertGreaterThanOrEqual(contrast(HearthPalette.darkLineHex, HearthPalette.darkCardHex), 3.0)
        XCTAssertGreaterThanOrEqual(contrast(HearthPalette.darkLineHex, HearthPalette.darkPaperHex), 3.0)
        XCTAssertGreaterThan(contrast(HearthPalette.darkChipHex, HearthPalette.darkCardHex), 1.3)
        XCTAssertGreaterThanOrEqual(contrast(HearthPalette.darkMutedHex, HearthPalette.darkSelectedHex), 4.5)
        XCTAssertGreaterThanOrEqual(contrast(HearthPalette.darkMutedHex, HearthPalette.darkChipHex), 4.5)
        XCTAssertGreaterThanOrEqual(contrast(HearthPalette.darkMutedHex, HearthPalette.darkCardHex), 4.5)
        XCTAssertGreaterThanOrEqual(contrast(HearthPalette.darkMutedHex, HearthPalette.darkPaperHex), 4.5)
        XCTAssertGreaterThanOrEqual(contrast(HearthPalette.darkEmberHex, HearthPalette.darkSelectedHex), 4.5)
        XCTAssertGreaterThanOrEqual(contrast(HearthPalette.darkEmberHex, HearthPalette.darkCardHex), 4.5)
        XCTAssertGreaterThanOrEqual(contrast(HearthPalette.darkEmberHex, HearthPalette.darkPaperHex), 4.5)
        XCTAssertGreaterThanOrEqual(contrast(HearthPalette.darkInkHex, HearthPalette.darkChipHex), 4.5)
        XCTAssertGreaterThanOrEqual(contrast(HearthPalette.darkInkHex, HearthPalette.darkSelectedHex), 4.5)
    }

    func testConstrainedSplitPaneAndOverflowThresholdMath() {
        XCTAssertEqual(HearthLayoutMetrics.overflowReaderPaneThreshold, 260)
        XCTAssertEqual(HearthLayoutMetrics.compactReaderPaneThreshold, 360)
        XCTAssertLessThan(
            HearthLayoutMetrics.overflowReaderPaneThreshold,
            HearthLayoutMetrics.compactReaderPaneThreshold
        )

        // Minimum Duo container (600pt) with an 84pt trailing status rail.
        let constrained = HearthLayoutMetrics(
            mode: .duo,
            containerSize: CGSize(width: 600, height: 800),
            safeAreaInsets: EdgeInsets(top: 0, leading: 0, bottom: 34, trailing: 84)
        )
        XCTAssertEqual(constrained.workspaceWidth, 516)
        XCTAssertEqual(
            constrained.splitLeftPaneWidth + constrained.paneDividerWidth + constrained.splitRightPaneWidth,
            constrained.workspaceWidth
        )
        XCTAssertEqual(constrained.splitLeftPaneWidth, HearthLayoutMetrics.inboxSplitMinListWidth)
        XCTAssertEqual(constrained.splitRightPaneWidth, 259)
        XCTAssertLessThan(constrained.splitRightPaneWidth, HearthLayoutMetrics.overflowReaderPaneThreshold)
        XCTAssertEqual(constrained.inboxReaderPaneWidth, 259)
        XCTAssertLessThan(constrained.inboxReaderPaneWidth, HearthLayoutMetrics.overflowReaderPaneThreshold)

        // Minimum Duo container without a trailing rail stays above the overflow threshold.
        let noRail = HearthLayoutMetrics(
            mode: .duo,
            containerSize: CGSize(width: 600, height: 800)
        )
        XCTAssertEqual(noRail.workspaceWidth, 600)
        XCTAssertGreaterThanOrEqual(noRail.splitRightPaneWidth, 280)
        XCTAssertGreaterThanOrEqual(noRail.splitRightPaneWidth, HearthLayoutMetrics.overflowReaderPaneThreshold)
        XCTAssertLessThan(noRail.splitRightPaneWidth, HearthLayoutMetrics.compactReaderPaneThreshold)
    }

    func testNarrowCoverAccountsForStatusRailAndMotionHonorsReduceMotion() {
        // iPhone Duo Closed: 466pt total minus 84pt trailing rail = 382pt workspace (< 385pt threshold).
        let duoCover = HearthLayoutMetrics(
            mode: .compact,
            containerSize: CGSize(width: 466, height: 678),
            safeAreaInsets: EdgeInsets(top: 0, leading: 0, bottom: 34, trailing: 84)
        )
        XCTAssertEqual(duoCover.workspaceWidth, 382)
        XCTAssertTrue(duoCover.isNarrowCover)

        // Standard iPhone 18 Pro (393pt, no rail) stays above narrowCoverThreshold.
        let standardPhone = HearthLayoutMetrics(
            mode: .compact,
            containerSize: CGSize(width: 393, height: 852)
        )
        XCTAssertEqual(standardPhone.workspaceWidth, 393)
        XCTAssertFalse(standardPhone.isNarrowCover)

        let reduced = HearthMotion.resolved(HearthMotion.snappy, reduceMotion: true)
        let full = HearthMotion.resolved(HearthMotion.snappy, reduceMotion: false)
        XCTAssertNotEqual(reduced, full)
    }
}
