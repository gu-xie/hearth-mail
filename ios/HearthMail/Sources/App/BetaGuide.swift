import SwiftUI

/// First-run instructions are also available from Settings during a test session.
struct BetaGuide: View {
    @Environment(\.hearthPalette) private var palette
    @EnvironmentObject private var store: HearthAppStore
    var buttonTitle = "Explore the inbox"
    let onContinue: () -> Void

    var body: some View {
        GeometryReader { geometry in
            let compact = geometry.size.height < 690
            ScrollView {
                guide(compact: compact)
                    .padding(.horizontal, 24)
                    .padding(.vertical, compact ? 14 : 24)
                    .frame(maxWidth: .infinity, minHeight: geometry.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .background(HearthAmbientBackdrop())
    }

    private func guide(compact: Bool) -> some View {
        VStack(alignment: .leading, spacing: compact ? 18 : 26) {
            HStack(spacing: 10) {
                HearthFlameIcon(size: 32, palette: palette, glowIntensity: 0.9)
                Text("Hearth Mail").font(.headline)
                Spacer()
                HearthTagView("Offline preview")
            }
            .padding(.top, compact ? 4 : 12)

            Spacer(minLength: 0)
            VStack(alignment: .leading, spacing: 10) {
                Text("A little less mail.")
                    .font(.system(.largeTitle, design: .serif))
                    .tracking(-0.8)
                Text("Try a sample inbox and calendar. Nothing you write will be sent.")
                    .foregroundStyle(palette.muted)
            }

            VStack(alignment: .leading, spacing: compact ? 14 : 22) {
                hint("archivebox", "Clear a conversation",
                     store.settings.swipeDirection == .rightArchives
                        ? "Swipe right to archive or left to snooze."
                        : "Swipe left to archive or right to snooze.")
                hint("tag", "Check the sorting", "Tap a label to see why it’s there or change it.")
                hint("flame", "Find your shortcuts", "Tap the flame to compose, review a sweep or add an event.")
            }

            Spacer(minLength: 0)
            VStack(spacing: 12) {
                Button(buttonTitle, action: onContinue)
                    .buttonStyle(HearthPrimaryButtonStyle(palette: palette))
                    .accessibilityIdentifier("exploreInbox")
                Text("Use fictional details only. Mail and events reset on restart. Your display and mail preferences stay on this device.")
                    .font(.footnote)
                    .foregroundStyle(palette.muted)
                    .multilineTextAlignment(.center)
            }
        }
        .foregroundStyle(palette.ink)
        .frame(maxWidth: 440, alignment: .leading)
    }

    private func hint(_ icon: String, _ title: String, _ detail: String) -> some View {
        HStack(alignment: .top, spacing: 14) {
            Image(systemName: icon)
                .font(.body.weight(.medium))
                .frame(width: 38, height: 38)
                .hearthGlass(.ultraThinMaterial, in: Circle(), elevation: .none)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.headline)
                Text(detail).font(.subheadline).foregroundStyle(palette.muted)
            }
        }
        .accessibilityElement(children: .combine)
    }
}
