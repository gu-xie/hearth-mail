#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <ServiceManagement/ServiceManagement.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

// Status codes shared with src-tauri/src/send_helper.rs:
//   0 = NotRegistered
//   1 = Enabled
//   2 = RequiresApproval (disabled in System Settings -> Login Items)
//   3 = NotFound (plist missing from Contents/Library/LaunchAgents)
//  -1 = Unsupported (outside .app bundle or macOS < 13)
//  -2 = Error

static const int32_t HEARTH_SM_STATUS_NOT_REGISTERED = 0;
static const int32_t HEARTH_SM_STATUS_ENABLED = 1;
static const int32_t HEARTH_SM_STATUS_REQUIRES_APPROVAL = 2;
static const int32_t HEARTH_SM_STATUS_NOT_FOUND = 3;
static const int32_t HEARTH_SM_STATUS_UNSUPPORTED = -1;
static const int32_t HEARTH_SM_STATUS_ERROR = -2;

static BOOL hearth_sm_is_bundled_app(void) {
    NSBundle *bundle = [NSBundle mainBundle];
    if (bundle == nil) {
        return NO;
    }
    NSString *bundleId = [bundle bundleIdentifier];
    if (bundleId == nil || [bundleId length] == 0) {
        return NO;
    }
    NSString *bundlePath = [bundle bundlePath];
    if (bundlePath == nil || ![bundlePath hasSuffix:@".app"]) {
        return NO;
    }
    return YES;
}

static void hearth_sm_write_error(char *buf, size_t buf_len, NSError *error, const char *fallback) {
    if (buf == NULL || buf_len == 0) {
        return;
    }
    buf[0] = '\0';
    const char *msg = fallback;
    if (error != nil) {
        NSString *desc = [error localizedDescription];
        if (desc != nil && [desc length] > 0) {
            const char *utf8 = [desc UTF8String];
            if (utf8 != NULL && utf8[0] != '\0') {
                msg = utf8;
            }
        }
    }
    if (msg != NULL) {
        strlcpy(buf, msg, buf_len);
    }
}

static int32_t hearth_sm_map_status(SMAppServiceStatus status) API_AVAILABLE(macos(13.0)) {
    switch (status) {
        case SMAppServiceStatusNotRegistered:
            return HEARTH_SM_STATUS_NOT_REGISTERED;
        case SMAppServiceStatusEnabled:
            return HEARTH_SM_STATUS_ENABLED;
        case SMAppServiceStatusRequiresApproval:
            return HEARTH_SM_STATUS_REQUIRES_APPROVAL;
        case SMAppServiceStatusNotFound:
            return HEARTH_SM_STATUS_NOT_FOUND;
        default:
            return HEARTH_SM_STATUS_ERROR;
    }
}

int32_t hearth_macos_send_helper_status(const char *plist_name) {
    @autoreleasepool {
        if (plist_name == NULL || plist_name[0] == '\0' || !hearth_sm_is_bundled_app()) {
            return HEARTH_SM_STATUS_UNSUPPORTED;
        }
        if (@available(macOS 13.0, *)) {
            NSString *nsPlist = [NSString stringWithUTF8String:plist_name];
            if (nsPlist == nil || [nsPlist length] == 0) {
                return HEARTH_SM_STATUS_ERROR;
            }
            @try {
                SMAppService *service = [SMAppService agentServiceWithPlistName:nsPlist];
                if (service == nil) {
                    return HEARTH_SM_STATUS_NOT_FOUND;
                }
                return hearth_sm_map_status(service.status);
            } @catch (NSException *exception) {
                (void)exception;
                return HEARTH_SM_STATUS_ERROR;
            }
        }
        return HEARTH_SM_STATUS_UNSUPPORTED;
    }
}

int32_t hearth_macos_send_helper_register(const char *plist_name, char *err_buf, size_t err_buf_len) {
    @autoreleasepool {
        if (err_buf != NULL && err_buf_len > 0) {
            err_buf[0] = '\0';
        }
        if (plist_name == NULL || plist_name[0] == '\0' || !hearth_sm_is_bundled_app()) {
            return HEARTH_SM_STATUS_UNSUPPORTED;
        }
        if (@available(macOS 13.0, *)) {
            NSString *nsPlist = [NSString stringWithUTF8String:plist_name];
            if (nsPlist == nil || [nsPlist length] == 0) {
                hearth_sm_write_error(err_buf, err_buf_len, nil, "Invalid helper plist name.");
                return HEARTH_SM_STATUS_ERROR;
            }
            @try {
                SMAppService *service = [SMAppService agentServiceWithPlistName:nsPlist];
                if (service == nil) {
                    hearth_sm_write_error(err_buf, err_buf_len, nil, "LaunchAgent plist not found.");
                    return HEARTH_SM_STATUS_NOT_FOUND;
                }
                NSError *error = nil;
                BOOL ok = [service registerAndReturnError:&error];
                int32_t mapped = hearth_sm_map_status(service.status);
                if (ok || mapped == HEARTH_SM_STATUS_ENABLED || mapped == HEARTH_SM_STATUS_REQUIRES_APPROVAL) {
                    return mapped;
                }
                hearth_sm_write_error(err_buf, err_buf_len, error, "Failed to register LaunchAgent.");
                return HEARTH_SM_STATUS_ERROR;
            } @catch (NSException *exception) {
                (void)exception;
                hearth_sm_write_error(err_buf, err_buf_len, nil, "Exception while registering LaunchAgent.");
                return HEARTH_SM_STATUS_ERROR;
            }
        }
        return HEARTH_SM_STATUS_UNSUPPORTED;
    }
}

int32_t hearth_macos_send_helper_unregister(const char *plist_name, char *err_buf, size_t err_buf_len) {
    @autoreleasepool {
        if (err_buf != NULL && err_buf_len > 0) {
            err_buf[0] = '\0';
        }
        if (plist_name == NULL || plist_name[0] == '\0' || !hearth_sm_is_bundled_app()) {
            return HEARTH_SM_STATUS_UNSUPPORTED;
        }
        if (@available(macOS 13.0, *)) {
            NSString *nsPlist = [NSString stringWithUTF8String:plist_name];
            if (nsPlist == nil || [nsPlist length] == 0) {
                hearth_sm_write_error(err_buf, err_buf_len, nil, "Invalid helper plist name.");
                return HEARTH_SM_STATUS_ERROR;
            }
            @try {
                SMAppService *service = [SMAppService agentServiceWithPlistName:nsPlist];
                if (service == nil) {
                    return HEARTH_SM_STATUS_NOT_REGISTERED;
                }
                if (service.status == SMAppServiceStatusNotRegistered
                    || service.status == SMAppServiceStatusNotFound) {
                    return HEARTH_SM_STATUS_NOT_REGISTERED;
                }
                NSError *error = nil;
                BOOL ok = [service unregisterAndReturnError:&error];
                if (ok || service.status == SMAppServiceStatusNotRegistered) {
                    return HEARTH_SM_STATUS_NOT_REGISTERED;
                }
                hearth_sm_write_error(err_buf, err_buf_len, error, "Failed to unregister LaunchAgent.");
                return HEARTH_SM_STATUS_ERROR;
            } @catch (NSException *exception) {
                (void)exception;
                hearth_sm_write_error(err_buf, err_buf_len, nil, "Exception while unregistering LaunchAgent.");
                return HEARTH_SM_STATUS_ERROR;
            }
        }
        return HEARTH_SM_STATUS_UNSUPPORTED;
    }
}

bool hearth_macos_send_helper_open_login_items(void) {
    @autoreleasepool {
        if (@available(macOS 13.0, *)) {
            @try {
                [SMAppService openSystemSettingsLoginItems];
                return true;
            } @catch (NSException *exception) {
                (void)exception;
            }
        }
        NSURL *fallback = [NSURL URLWithString:@"x-apple.systempreferences:com.apple.LoginItems-Settings.extension"];
        if (fallback != nil) {
            return [[NSWorkspace sharedWorkspace] openURL:fallback] ? true : false;
        }
        return false;
    }
}
