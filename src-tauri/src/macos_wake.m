#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>

typedef void (*HearthSystemWakeCallback)(void);

static HearthSystemWakeCallback g_wake_callback = NULL;
static id g_wake_observer = nil;

void hearth_install_wake_observer(HearthSystemWakeCallback cb) {
    g_wake_callback = cb;
    if (g_wake_observer != nil) {
        return;
    }
    NSNotificationCenter *center = [[NSWorkspace sharedWorkspace] notificationCenter];
    if (center == nil) {
        return;
    }
    g_wake_observer = [center addObserverForName:NSWorkspaceDidWakeNotification
                                          object:nil
                                           queue:nil
                                      usingBlock:^(NSNotification * _Nonnull note) {
        (void)note;
        HearthSystemWakeCallback callback = g_wake_callback;
        if (callback != NULL) {
            callback();
        }
    }];
}
