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
}
