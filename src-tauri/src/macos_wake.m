#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <Network/Network.h>

typedef void (*HearthSystemWakeCallback)(void);
typedef void (*HearthNetworkChangeCallback)(bool reachable);

static HearthSystemWakeCallback g_wake_callback = NULL;
static id g_wake_observer = nil;

static HearthNetworkChangeCallback g_network_callback = NULL;
static nw_path_monitor_t g_path_monitor = nil;
static dispatch_queue_t g_path_queue = nil;
static BOOL g_has_initial_path = NO;
static BOOL g_last_satisfied = NO;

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

void hearth_install_network_monitor(HearthNetworkChangeCallback cb) {
    g_network_callback = cb;
    if (g_path_monitor != nil) {
        return;
    }
    g_path_queue = dispatch_queue_create("com.hearthmail.network-monitor", DISPATCH_QUEUE_SERIAL);
    g_path_monitor = nw_path_monitor_create();
    if (g_path_monitor == nil || g_path_queue == nil) {
        return;
    }
    nw_path_monitor_set_update_handler(g_path_monitor, ^(nw_path_t _Nonnull path) {
        nw_path_status_t status = nw_path_get_status(path);
        BOOL satisfied = (status == nw_path_status_satisfied);
        if (!g_has_initial_path) {
            g_has_initial_path = YES;
            g_last_satisfied = satisfied;
            return;
        }
        // Fire on reachability transitions AND whenever a satisfied path updates (e.g., Wi-Fi <-> Ethernet/VPN).
        if (satisfied || g_last_satisfied != satisfied) {
            g_last_satisfied = satisfied;
            HearthNetworkChangeCallback callback = g_network_callback;
            if (callback != NULL) {
                callback(satisfied ? true : false);
            }
        }
    });
    nw_path_monitor_set_queue(g_path_monitor, g_path_queue);
    nw_path_monitor_start(g_path_monitor);
}
