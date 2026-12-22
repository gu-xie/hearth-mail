#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#include <stdbool.h>

// Reliable macOS window drag support for WKWebView / Tauri overlay titlebars.
//
// Tauri's default `start_dragging` delegates to `tao`'s `drag_window()`, which reads
// `[NSApp currentEvent]` after an asynchronous WKWebView XPC + Tauri IPC round-trip.
// By the time that callback executes on the main thread, `[NSApp currentEvent]` is
// frequently `nil` or has already advanced to `LeftMouseDragged` / `MouseMoved`,
// causing `-[NSWindow performWindowDragWithEvent:]` to bail out or silently fail.
//
// Installing a lightweight local `NSEvent` monitor captures the real hardware-backed
// `LeftMouseDown` event synchronously before WKWebView forwards it over XPC, then
// hands that exact event to `-[NSWindow performWindowDragWithEvent:]`.

static id g_left_mouse_monitor = nil;
static NSEvent *g_last_left_mouse_down = nil;
static NSTimeInterval g_last_left_mouse_down_uptime = 0;
static const NSTimeInterval kMaxCachedMouseDownAgeSeconds = 2.0;

void hearth_macos_install_window_drag_monitor(void) {
    dispatch_block_t install = ^{
        if (g_left_mouse_monitor != nil) {
            return;
        }
        NSEventMask mask = NSEventMaskLeftMouseDown | NSEventMaskLeftMouseUp;
        g_left_mouse_monitor = [NSEvent addLocalMonitorForEventsMatchingMask:mask
                                                                     handler:^NSEvent * _Nullable(NSEvent *event) {
            if (event != nil) {
                if (event.type == NSEventTypeLeftMouseDown) {
                    g_last_left_mouse_down = event;
                    g_last_left_mouse_down_uptime = [[NSProcessInfo processInfo] systemUptime];
                } else if (event.type == NSEventTypeLeftMouseUp) {
                    g_last_left_mouse_down = nil;
                    g_last_left_mouse_down_uptime = 0;
                }
            }
            return event;
        }];
    };

    if ([NSThread isMainThread]) {
        install();
    } else {
        dispatch_async(dispatch_get_main_queue(), install);
    }
}

bool hearth_macos_start_window_drag(void *ns_window_ptr) {
    if (ns_window_ptr == NULL || ![NSThread isMainThread]) {
        return false;
    }

    if (g_left_mouse_monitor == nil) {
        hearth_macos_install_window_drag_monitor();
    }

    NSWindow *window = (__bridge NSWindow *)ns_window_ptr;
    if (window == nil || ![window isVisible] || ![window isMovable]) {
        return false;
    }
    if (([window styleMask] & NSWindowStyleMaskFullScreen) != 0) {
        return false;
    }
    // Do not initiate a drag if the left mouse button was already released.
    if (([NSEvent pressedMouseButtons] & 1) == 0) {
        g_last_left_mouse_down = nil;
        g_last_left_mouse_down_uptime = 0;
        return false;
    }

    NSInteger targetWindowNumber = [window windowNumber];
    NSEvent *dragEvent = nil;

    // 1. Prefer live [NSApp currentEvent] when it is a matching LeftMouseDown.
    NSEvent *current = [NSApp currentEvent];
    if (current != nil &&
        current.type == NSEventTypeLeftMouseDown &&
        current.windowNumber == targetWindowNumber) {
        dragEvent = current;
    }

    // 2. Otherwise use the real hardware-backed LeftMouseDown captured synchronously
    //    by our local event monitor before WKWebView's async XPC/IPC round-trip.
    if (dragEvent == nil && g_last_left_mouse_down != nil) {
        NSTimeInterval now = [[NSProcessInfo processInfo] systemUptime];
        NSTimeInterval age = now - g_last_left_mouse_down_uptime;
        if (age >= 0.0 &&
            age <= kMaxCachedMouseDownAgeSeconds &&
            g_last_left_mouse_down.windowNumber == targetWindowNumber) {
            dragEvent = g_last_left_mouse_down;
        }
    }

    // 3. Final fallback: synthesize a LeftMouseDown in window-local coordinates.
    if (dragEvent == nil) {
        NSPoint screenPoint = [NSEvent mouseLocation];
        NSPoint windowPoint = [window convertPointFromScreen:screenPoint];
        dragEvent = [NSEvent mouseEventWithType:NSEventTypeLeftMouseDown
                                       location:windowPoint
                                  modifierFlags:[NSEvent modifierFlags]
                                      timestamp:[[NSProcessInfo processInfo] systemUptime]
                                   windowNumber:targetWindowNumber
                                        context:nil
                                    eventNumber:0
                                     clickCount:1
                                       pressure:1.0];
    }

    if (dragEvent == nil) {
        return false;
    }

    g_last_left_mouse_down = nil;
    g_last_left_mouse_down_uptime = 0;

    @try {
        [window performWindowDragWithEvent:dragEvent];
        return true;
    } @catch (NSException *exception) {
        (void)exception;
        return false;
    }
}
