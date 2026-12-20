import SwiftUI

struct ModelEditor: View {
    let role: ModelRole
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var config = ModelProfile(provider: .off)
    @State private var key = ""
    @State private var keepKey = false
    @State private var result: String?
    @State private var error: String?
    @State private var testing: Task<Void, Never>?
    @State private var loaded = false
    @State private var confirmRemoveKey = false
    @FocusState private var focused: Field?
    private enum Field { case url, model, key }

    private var canSave: Bool {
        !config.provider.network || (config.consent && !config.model.isEmpty && !config.baseURL.isEmpty)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                Text(role == .decision ? "Sort new mail into your inbox labels. You can always correct a label."
                     : "Ask for a rewrite in Compose, then compare it with your draft before applying it.")
                    .foregroundStyle(palette.muted)
                providerMenu
                if config.provider.network {
                    apiFields
                    testSection
                    if store.connected { consentSection }
                } else {
                    Label(localExplanation, systemImage: "iphone")
                        .font(.subheadline)
                        .foregroundStyle(palette.muted)
                }
                if let error {
                    Label(error, systemImage: "exclamationmark.circle")
                        .font(.subheadline).foregroundStyle(palette.danger)
                        .accessibilityIdentifier("modelValidationError")
                }
                if store.connected {
                    Button("Save settings") { save() }
                        .buttonStyle(HearthPrimaryButtonStyle(palette: palette))
                        .disabled(!canSave || testing != nil)
                        .opacity(canSave ? 1 : 0.45)
                        .accessibilityIdentifier("saveModel")
                    if store.profile(role).provider.network {
                        Button("Turn off and remove API key", role: .destructive) {
                            confirmRemoveKey = true
                        }
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .disabled(testing != nil)
                    }
                } else {
                    Text("Connect Gmail to save these settings. The sample inbox always uses local examples.")
                        .font(.footnote).foregroundStyle(palette.muted)
                }
            }
            .padding(20).frame(maxWidth: 520).frame(maxWidth: .infinity)
        }
        .background(palette.paper.ignoresSafeArea())
        .foregroundStyle(palette.ink)
        .scrollDismissesKeyboard(.interactively)
        .navigationTitle(role.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                if focused != nil {
                    Button("Done") { focused = nil }
                        .accessibilityIdentifier("finishModelEditing")
                }
            }
        }
        .onAppear {
            guard !loaded else { return }
            loaded = true
            config = store.profile(role)
            keepKey = (try? store.savedKey(role, for: config).isEmpty) == false
        }
        .onDisappear {
            testing?.cancel()
            testing = nil
            key = ""
        }
        .confirmationDialog("Turn off \(role.title) and remove API key?", isPresented: $confirmRemoveKey, titleVisibility: .visible) {
            Button("Turn off and remove key", role: .destructive) {
                config = ModelProfile(provider: .off)
                keepKey = false
                key = ""
                save()
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("The saved API key will be deleted from this device’s Keychain.")
        }
    }

    private var localExplanation: String {
        if config.provider == .onDevice { return "Simple rules classify mail on this device. No API key is needed." }
        if role == .decision { return "Use Gmail’s own categories without running a classifier." }
        return "Compose without external suggestions. Drafts stay on your device."
    }

    private var providerMenu: some View {
        VStack(spacing: 0) {
            ForEach(role.providers, id: \.self) { provider in
                Button {
                    guard provider != config.provider else { return }
                    focused = nil
                    clearResult()
                    config = ModelProfile(provider: provider)
                    keepKey = false
                    key = ""
                } label: {
                    HStack {
                        Text(provider.name)
                        Spacer()
                        if config.provider == provider {
                            Image(systemName: "checkmark").fontWeight(.semibold).foregroundStyle(palette.successInk)
                        } else if provider.network {
                            Text(provider.customURL ? "Custom URL" : "Cloud")
                                .font(.footnote).foregroundStyle(palette.muted)
                        }
                    }
                    .padding(.horizontal, 16).frame(minHeight: 48).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("provider_\(provider.rawValue)")
                .accessibilityAddTraits(config.provider == provider ? .isSelected : [])
                if provider != role.providers.last { Divider().padding(.leading, 16) }
            }
        }
        .hearthCard(cornerRadius: 16)
        .disabled(testing != nil)
    }

    private var apiFields: some View {
        VStack(alignment: .leading, spacing: 12) {
            if config.provider.customURL {
                field("Base URL") {
                    TextField("https://example.com/v1", text: $config.baseURL)
                        .keyboardType(.URL).focused($focused, equals: .url)
                        .submitLabel(.next)
                        .onSubmit { focused = .model }
                        .accessibilityIdentifier("modelURL")
                        .onChange(of: config.baseURL) { _, _ in
                            keepKey = false
                            key = ""
                            config.consent = false
                            clearResult()
                        }
                }
                Text("For a model on your Mac, use its network address. On iPhone, localhost points to the phone itself.")
                    .font(.footnote).foregroundStyle(palette.muted)
            } else {
                Label(config.host, systemImage: "lock").font(.subheadline).foregroundStyle(palette.muted)
            }
            field("Model ID") {
                TextField("Model name from your provider", text: $config.model)
                    .focused($focused, equals: .model)
                    .submitLabel(config.isHTTP || keepKey ? .done : .next)
                    .onSubmit { focused = config.isHTTP || keepKey ? nil : .key }
                    .accessibilityIdentifier("modelID")
                    .onChange(of: config.model) { _, _ in
                        config.consent = false
                        clearResult()
                    }
            }
            if !config.isHTTP {
                field("API key") {
                    if keepKey {
                        HStack {
                            Label("Saved in Keychain", systemImage: "key").font(.subheadline)
                            Spacer()
                            Button("Replace") { keepKey = false; clearResult() }.font(.subheadline.weight(.medium))
                        }
                    } else {
                        SecureField(config.provider.customURL ? "Optional for a private server" : "Paste your API key", text: $key)
                            .focused($focused, equals: .key)
                            .submitLabel(.done)
                            .onSubmit { focused = nil }
                            .accessibilityIdentifier("modelKey")
                            .onChange(of: key) { _, _ in clearResult() }
                    }
                }
                Text("Each model has its own key in this device’s Keychain. Changing servers clears the key.")
                    .font(.footnote).foregroundStyle(palette.muted)
            } else {
                Label("HTTP is unencrypted. Use only a trusted private network and a server without an API key.",
                      systemImage: "exclamationmark.triangle")
                    .font(.footnote).foregroundStyle(palette.danger)
            }
        }
        .disabled(testing != nil)
    }

    private func field<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).font(.subheadline.weight(.medium))
            content()
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .padding(.horizontal, 14).frame(minHeight: 46)
                .hearthCard(cornerRadius: 12)
        }
    }

    private var testSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button {
                if let testing { testing.cancel() }
                else { test() }
            } label: {
                HStack {
                    if testing != nil { ProgressView().controlSize(.small) }
                    Text(testing == nil ? "Test connection" : "Cancel test").fontWeight(.medium)
                }
                .frame(maxWidth: .infinity, minHeight: 46)
                .background(palette.chip, in: Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("testModel")
            if let result {
                Label(result, systemImage: "checkmark.circle").foregroundStyle(palette.successInk).font(.footnote)
            } else {
                Text("Sends fictional text only. Your provider may charge for this request.")
                    .font(.footnote).foregroundStyle(palette.muted)
            }
        }
    }

    private var consentSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            Toggle(isOn: $config.consent) {
                Text("Allow \(config.host.isEmpty ? "this server" : config.host) to process text")
                    .font(.body.weight(.medium))
            }
            .tint(palette.archiveGreen)
            .accessibilityIdentifier("modelConsent")
            Text(role.sharing + " Use only a provider that won’t train on your data.")
                .font(.footnote).foregroundStyle(palette.muted)
        }
    }

    private func clearResult() { result = nil; error = nil }

    private func resolvedKey() throws -> String {
        if keepKey { return try store.savedKey(role, for: config) }
        return key.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func test() {
        focused = nil
        clearResult()
        testing = Task {
            defer { testing = nil }
            do {
                let message = try await store.testModel(role, profile: config, key: resolvedKey())
                try Task.checkCancellation()
                result = message
            } catch is CancellationError { return }
            catch { self.error = ConnectionError.describe(error) }
        }
    }

    private func save() {
        do {
            try store.configure(role, profile: config, key: resolvedKey())
            dismiss()
        } catch { self.error = ConnectionError.describe(error) }
    }
}
