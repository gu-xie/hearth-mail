import SwiftUI
import UIKit
import WebKit

/// Renders a sanitized HTML email inside an auto-sizing, JavaScript-disabled `WKWebView`.
///
/// Key properties:
/// - `allowsContentJavaScript = false` blocks all sender JavaScript; native measurement runs
///   exclusively in WebKit's isolated `.defaultClient` content world.
/// - `WKWebsiteDataStore.nonPersistent()` prevents cookies or persistent storage leaks.
/// - Disables vertical inner scrolling so the outer SwiftUI `ScrollView` and edge-swipe /
///   pager gestures work seamlessly without gesture conflict.
/// - Proportionally scales wide fixed-width email tables (e.g. 600px newsletters/receipts)
///   to fit the reader pane cleanly on both iPhone portrait and Duo split layouts.
/// - Cancels all in-frame navigations and forwards allowlisted link taps to `onOpenLink`.
public struct HTMLEmailWebView: View {
    public let messageID: String
    public let rawHTML: String
    public let inlineImages: [String: String]
    public let allowRemoteImages: Bool
    public let palette: HearthPalette
    public let largeText: Bool
    public let onOpenLink: (URL) -> Void
    public let onBlockedImagesChanged: ((Int) -> Void)?

    @State private var contentHeight: CGFloat = 120
    @State private var availableWidth: CGFloat = 0

    public init(
        messageID: String,
        rawHTML: String,
        inlineImages: [String: String] = [:],
        allowRemoteImages: Bool,
        palette: HearthPalette,
        largeText: Bool,
        onOpenLink: @escaping (URL) -> Void,
        onBlockedImagesChanged: ((Int) -> Void)? = nil
    ) {
        self.messageID = messageID
        self.rawHTML = rawHTML
        self.inlineImages = inlineImages
        self.allowRemoteImages = allowRemoteImages
        self.palette = palette
        self.largeText = largeText
        self.onOpenLink = onOpenLink
        self.onBlockedImagesChanged = onBlockedImagesChanged
    }

    private var prepared: PreparedHTMLEmail {
        HTMLEmailSanitizer.prepare(
            rawHTML: rawHTML,
            allowRemoteImages: allowRemoteImages,
            inlineImages: inlineImages,
            palette: palette,
            largeText: largeText
        )
    }

    public var body: some View {
        let doc = prepared
        HTMLEmailWebViewRepresentable(
            renderKey: RenderKey(
                messageID: messageID,
                htmlHash: doc.documentHTML.hashValue,
                htmlLength: doc.documentHTML.utf8.count
            ),
            documentHTML: doc.documentHTML,
            availableWidth: availableWidth,
            contentHeight: $contentHeight,
            onOpenLink: onOpenLink
        )
        .frame(maxWidth: .infinity)
        .frame(height: max(36, contentHeight))
        .background {
            if doc.usesLightPaperInDarkMode {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(Color.white)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: doc.usesLightPaperInDarkMode ? 12 : 4, style: .continuous))
        .background(
            GeometryReader { proxy in
                Color.clear
                    .onAppear {
                        let w = floor(proxy.size.width)
                        if w > 0 && abs(w - availableWidth) > 1 {
                            availableWidth = w
                        }
                    }
                    .onChange(of: proxy.size.width) { _, newWidth in
                        let w = floor(newWidth)
                        if w > 0 && abs(w - availableWidth) > 1 {
                            availableWidth = w
                        }
                    }
            }
        )
        .onAppear {
            onBlockedImagesChanged?(doc.blockedRemoteImages)
        }
        .onChange(of: doc.blockedRemoteImages) { _, count in
            onBlockedImagesChanged?(count)
        }
        .accessibilityIdentifier("htmlEmailBody_\(messageID)")
    }
}

private struct RenderKey: Equatable {
    let messageID: String
    let htmlHash: Int
    let htmlLength: Int
}

private struct HTMLEmailWebViewRepresentable: UIViewRepresentable {
    let renderKey: RenderKey
    let documentHTML: String
    let availableWidth: CGFloat
    @Binding var contentHeight: CGFloat
    let onOpenLink: (URL) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(contentHeight: $contentHeight, onOpenLink: onOpenLink)
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = false
        config.dataDetectorTypes = [.link, .phoneNumber]
        config.allowsInlineMediaPlayback = false

        let handler = WeakScriptMessageHandler(delegate: context.coordinator)
        config.userContentController.add(handler, contentWorld: .defaultClient, name: Coordinator.metricsMessageName)

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.scrollView.isScrollEnabled = false
        webView.scrollView.bounces = false
        webView.scrollView.alwaysBounceVertical = false
        webView.scrollView.alwaysBounceHorizontal = false
        webView.scrollView.showsVerticalScrollIndicator = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.allowsLinkPreview = false
        webView.allowsBackForwardNavigationGestures = false

        context.coordinator.webView = webView
        context.coordinator.lastRenderKey = renderKey
        context.coordinator.lastDocumentHTML = documentHTML
        context.coordinator.lastMeasuredWidth = availableWidth
        context.coordinator.processTerminationReloads = 0
        webView.loadHTMLString(documentHTML, baseURL: nil)
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        context.coordinator.onOpenLink = onOpenLink
        if context.coordinator.lastRenderKey != renderKey {
            context.coordinator.lastRenderKey = renderKey
            context.coordinator.lastDocumentHTML = documentHTML
            context.coordinator.lastMeasuredWidth = availableWidth
            context.coordinator.didFinishInitialLoad = false
            context.coordinator.processTerminationReloads = 0
            webView.loadHTMLString(documentHTML, baseURL: nil)
        } else if availableWidth > 0,
                  abs(availableWidth - context.coordinator.lastMeasuredWidth) > 2 {
            context.coordinator.lastMeasuredWidth = availableWidth
            if context.coordinator.didFinishInitialLoad {
                context.coordinator.remeasureLayout(in: webView, containerWidth: availableWidth)
            }
        }
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        webView.navigationDelegate = nil
        webView.uiDelegate = nil
        webView.configuration.userContentController.removeScriptMessageHandler(
            forName: Coordinator.metricsMessageName,
            contentWorld: .defaultClient
        )
        webView.stopLoading()
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        static let metricsMessageName = "hearthMetrics"
        static let minHeight: CGFloat = 36
        static let maxHeight: CGFloat = 20_000

        @Binding var contentHeight: CGFloat
        var onOpenLink: (URL) -> Void
        weak var webView: WKWebView?
        var lastRenderKey: RenderKey?
        var lastDocumentHTML: String = ""
        var lastMeasuredWidth: CGFloat = 0
        var didFinishInitialLoad = false
        var processTerminationReloads = 0
        private static let maxProcessTerminationReloads = 2

        init(contentHeight: Binding<CGFloat>, onOpenLink: @escaping (URL) -> Void) {
            self._contentHeight = contentHeight
            self.onOpenLink = onOpenLink
        }

        // MARK: - Isolated `.defaultClient` Measurement & Auto-Fit Script

        /// Runs strictly inside `.defaultClient` (isolated from email content, which has JS disabled).
        /// Fits wide fixed-width tables proportionally to `containerWidth` and reports exact height.
        private static let measurementScript = """
        (function() {
          var targetWidth = __CONTAINER_WIDTH__;
          var docEl = document.documentElement;
          var body = document.body;
          var root = document.getElementById('hearth-root') || body;
          if (!docEl || !body || !root) return;

          function fitAndMeasure() {
            var width = targetWidth > 0 ? targetWidth : (window.innerWidth || docEl.clientWidth || 320);
            if (width <= 0) return;

            root.style.transform = '';
            root.style.transformOrigin = '';
            root.style.width = '100%';
            body.style.width = '';
            body.style.removeProperty('height');

            var naturalWidth = Math.max(root.scrollWidth || 0, body.scrollWidth || 0);
            var scale = 1;
            var needsHorizontalScroll = false;
            if (naturalWidth > width + 2) {
              var rawScale = width / naturalWidth;
              if (rawScale < 0.55) {
                scale = 0.55;
                needsHorizontalScroll = true;
              } else {
                scale = rawScale;
              }
              root.style.width = naturalWidth + 'px';
              root.style.transformOrigin = 'top left';
              root.style.transform = 'scale(' + scale + ')';
              if (needsHorizontalScroll) {
                body.style.width = Math.ceil(naturalWidth * scale) + 'px';
              }
            }

            var rootRect = root.getBoundingClientRect();
            var scaledHeight = rootRect && isFinite(rootRect.height) ? rootRect.height : 0;
            var unscaledScrollHeight = Math.max(root.scrollHeight || 0, root.offsetHeight || 0) * scale;
            var h = Math.max(scaledHeight, unscaledScrollHeight);

            var children = root.children || [];
            for (var i = 0; i < children.length; i++) {
              var child = children[i];
              var cs = window.getComputedStyle(child);
              if (cs && cs.position === 'fixed') continue;
              var r = child.getBoundingClientRect();
              if (r && (r.width > 0 || r.height > 0)) {
                var bottom = r.bottom - (rootRect ? rootRect.top : 0);
                if (isFinite(bottom) && bottom > h) h = bottom;
              }
            }

            var clamped = Math.max(36, Math.min(20000, Math.ceil(h + 2)));
            if (scale < 1) {
              body.style.setProperty('height', clamped + 'px', 'important');
            }
            if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.hearthMetrics) {
              window.webkit.messageHandlers.hearthMetrics.postMessage({
                height: clamped,
                needsHorizontalScroll: needsHorizontalScroll
              });
            }
          }

          fitAndMeasure();
          if (!window.__hearthObserversInstalled) {
            window.__hearthObserversInstalled = true;
            var scheduled = false;
            var schedule = function() {
              if (scheduled) return;
              scheduled = true;
              requestAnimationFrame(function() {
                scheduled = false;
                fitAndMeasure();
              });
            };
            var imgs = document.querySelectorAll('img');
            for (var i = 0; i < imgs.length; i++) {
              if (!imgs[i].complete) {
                imgs[i].addEventListener('load', schedule, { once: true });
                imgs[i].addEventListener('error', schedule, { once: true });
              }
            }
            if (typeof ResizeObserver === 'function') {
              try {
                var ro = new ResizeObserver(schedule);
                ro.observe(root);
              } catch (e) {}
            }
            setTimeout(fitAndMeasure, 120);
            setTimeout(fitAndMeasure, 450);
          }
        })();
        """

        func remeasureLayout(in webView: WKWebView, containerWidth: CGFloat) {
            let widthVal = containerWidth > 0 ? containerWidth : webView.bounds.width
            let script = Self.measurementScript.replacingOccurrences(
                of: "__CONTAINER_WIDTH__",
                with: String(format: "%.2f", max(0, widthVal))
            )
            webView.evaluateJavaScript(script, in: nil, in: .defaultClient) { _ in }
        }

        // MARK: - WKScriptMessageHandler

        func userContentController(
            _ userContentController: WKUserContentController,
            didReceive message: WKScriptMessage
        ) {
            guard message.name == Self.metricsMessageName,
                  let dict = message.body as? [String: Any],
                  let rawHeight = dict["height"] as? Double else { return }
            let clamped = min(Self.maxHeight, max(Self.minHeight, CGFloat(rawHeight)))
            let needsHScroll = (dict["needsHorizontalScroll"] as? Bool) ?? false

            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                if let webView = self.webView {
                    webView.scrollView.isScrollEnabled = needsHScroll
                    webView.scrollView.showsHorizontalScrollIndicator = needsHScroll
                }
                if abs(self.contentHeight - clamped) > 1 {
                    self.contentHeight = clamped
                }
            }
        }

        // MARK: - WKNavigationDelegate

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            didFinishInitialLoad = true
            let width = lastMeasuredWidth > 0 ? lastMeasuredWidth : webView.bounds.width
            remeasureLayout(in: webView, containerWidth: width)
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            guard !lastDocumentHTML.isEmpty,
                  processTerminationReloads < Self.maxProcessTerminationReloads else { return }
            processTerminationReloads += 1
            didFinishInitialLoad = false
            webView.loadHTMLString(lastDocumentHTML, baseURL: nil)
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
        ) {
            let url = navigationAction.request.url
            if navigationAction.navigationType == .other {
                if url == nil || url?.scheme?.lowercased() == "about" {
                    decisionHandler(.allow)
                    return
                }
            }
            decisionHandler(.cancel)
            if let url,
               (navigationAction.navigationType == .linkActivated || navigationAction.targetFrame == nil),
               HTMLEmailSanitizer.isSafeExternalURL(url) {
                let handler = onOpenLink
                DispatchQueue.main.async {
                    handler(url)
                }
            }
        }

        // MARK: - WKUIDelegate

        func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            if let url = navigationAction.request.url, HTMLEmailSanitizer.isSafeExternalURL(url) {
                let handler = onOpenLink
                DispatchQueue.main.async {
                    handler(url)
                }
            }
            return nil
        }
    }
}

/// Prevents retain cycle between `WKUserContentController` and `Coordinator`.
private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var delegate: WKScriptMessageHandler?

    init(delegate: WKScriptMessageHandler) {
        self.delegate = delegate
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        delegate?.userContentController(userContentController, didReceive: message)
    }
}
