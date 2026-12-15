#import <AppKit/AppKit.h>
#import <CoreServices/CoreServices.h>
#import <Foundation/Foundation.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

static char *hearth_default_mail_strdup(NSString *str) {
    if (str == nil) {
        return NULL;
    }
    const char *utf8 = [str UTF8String];
    if (utf8 == NULL) {
        return NULL;
    }
    return strdup(utf8);
}

static void hearth_default_mail_set_error(char **out_error, NSString *message) {
    if (out_error == NULL) {
        return;
    }
    *out_error = hearth_default_mail_strdup(message);
}

static NSString *hearth_app_display_name(NSURL *appURL, NSBundle *appBundle) {
    NSString *name = nil;
    if (appURL != nil && appURL.path != nil) {
        name = [[NSFileManager defaultManager] displayNameAtPath:appURL.path];
    }
    if ((name == nil || name.length == 0) && appBundle != nil) {
        id displayName = [appBundle objectForInfoDictionaryKey:@"CFBundleDisplayName"];
        if ([displayName isKindOfClass:[NSString class]] && ((NSString *)displayName).length > 0) {
            name = (NSString *)displayName;
        } else {
            id bundleName = [appBundle objectForInfoDictionaryKey:@"CFBundleName"];
            if ([bundleName isKindOfClass:[NSString class]] && ((NSString *)bundleName).length > 0) {
                name = (NSString *)bundleName;
            }
        }
    }
    if ((name == nil || name.length == 0) && appURL != nil) {
        name = appURL.lastPathComponent;
    }
    if (name == nil) {
        return nil;
    }
    NSString *trimmed = [name stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if ([trimmed.lowercaseString hasSuffix:@".app"] && trimmed.length > 4) {
        trimmed = [trimmed substringToIndex:(trimmed.length - 4)];
    }
    return trimmed.length > 0 ? trimmed : nil;
}

// Queries the current macOS default handler for `mailto:` without prompting.
// Returns a newly allocated UTF-8 JSON string:
//   { "current_handler_name": string|null, "current_handler_id": string|null, "own_bundle_id": string|null }
char *hearth_macos_get_default_mail_app_json(char **out_error) {
    @autoreleasepool {
        if (out_error != NULL) {
            *out_error = NULL;
        }
        @try {
            NSURL *mailtoURL = [NSURL URLWithString:@"mailto:test@example.com"];
            NSURL *appURL = [[NSWorkspace sharedWorkspace] URLForApplicationToOpenURL:mailtoURL];

            NSString *handlerName = nil;
            NSString *handlerId = nil;
            if (appURL != nil) {
                NSBundle *appBundle = [NSBundle bundleWithURL:appURL];
                handlerId = appBundle.bundleIdentifier;
                handlerName = hearth_app_display_name(appURL, appBundle);
            }

            NSString *ownBundleId = [[NSBundle mainBundle] bundleIdentifier];

            NSDictionary *payload = @{
                @"current_handler_name": handlerName ?: [NSNull null],
                @"current_handler_id": handlerId ?: [NSNull null],
                @"own_bundle_id": ownBundleId ?: [NSNull null],
            };
            NSError *jsonError = nil;
            NSData *data = [NSJSONSerialization dataWithJSONObject:payload options:0 error:&jsonError];
            if (data == nil) {
                hearth_default_mail_set_error(
                    out_error,
                    jsonError.localizedDescription ?: @"Failed to encode default mail app status"
                );
                return NULL;
            }
            NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
            return hearth_default_mail_strdup(json);
        } @catch (NSException *exception) {
            hearth_default_mail_set_error(
                out_error,
                exception.reason ?: @"Unexpected macOS error while checking default mail app"
            );
            return NULL;
        }
    }
}

// Requests macOS to set the running Hearth Mail.app bundle as the default handler for `mailto:`.
// Must be invoked from a background worker thread (blocks on dispatch semaphore until the
// asynchronous macOS confirmation prompt completes).
// Returns true on success or user cancellation (caller re-reads live OS status afterwards);
// returns false with `*out_error` populated on failure.
bool hearth_macos_set_default_mail_app(char **out_error) {
    @autoreleasepool {
        if (out_error != NULL) {
            *out_error = NULL;
        }
        @try {
            NSBundle *mainBundle = [NSBundle mainBundle];
            NSURL *bundleURL = mainBundle.bundleURL;
            if (bundleURL == nil ||
                [[bundleURL pathExtension] caseInsensitiveCompare:@"app"] != NSOrderedSame) {
                hearth_default_mail_set_error(
                    out_error,
                    @"Setting the default mail app requires running the installed Hearth Mail.app bundle."
                );
                return false;
            }

            if (@available(macOS 12.0, *)) {
                dispatch_semaphore_t sem = dispatch_semaphore_create(0);
                __block NSError *callbackError = nil;

                dispatch_async(dispatch_get_main_queue(), ^{
                    [[NSWorkspace sharedWorkspace]
                        setDefaultApplicationAtURL:bundleURL
                            toOpenURLsWithScheme:@"mailto"
                               completionHandler:^(NSError * _Nullable error) {
                                   callbackError = error;
                                   dispatch_semaphore_signal(sem);
                               }];
                });

                dispatch_time_t timeout =
                    dispatch_time(DISPATCH_TIME_NOW, (int64_t)(120 * NSEC_PER_SEC));
                long waited = dispatch_semaphore_wait(sem, timeout);
                if (waited != 0) {
                    hearth_default_mail_set_error(
                        out_error,
                        @"Timed out waiting for macOS to update the default mail app."
                    );
                    return false;
                }

                if (callbackError != nil) {
                    BOOL userCancelled =
                        ([callbackError.domain isEqualToString:NSCocoaErrorDomain] &&
                         callbackError.code == NSUserCancelledError) ||
                        ([callbackError.domain isEqualToString:NSOSStatusErrorDomain] &&
                         callbackError.code == -128);
                    if (userCancelled) {
                        return true;
                    }
                    hearth_default_mail_set_error(
                        out_error,
                        callbackError.localizedDescription
                            ?: @"macOS could not update the default mail app."
                    );
                    return false;
                }
                return true;
            } else {
                NSString *bundleId = mainBundle.bundleIdentifier;
                if (bundleId == nil || bundleId.length == 0) {
                    hearth_default_mail_set_error(
                        out_error,
                        @"Missing bundle identifier for Hearth Mail.app."
                    );
                    return false;
                }
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
                OSStatus status = LSSetDefaultHandlerForURLScheme(
                    CFSTR("mailto"),
                    (__bridge CFStringRef)bundleId
                );
#pragma clang diagnostic pop
                if (status != noErr) {
                    hearth_default_mail_set_error(
                        out_error,
                        [NSString stringWithFormat:@"macOS Launch Services returned error %d.", (int)status]
                    );
                    return false;
                }
                return true;
            }
        } @catch (NSException *exception) {
            hearth_default_mail_set_error(
                out_error,
                exception.reason ?: @"Unexpected macOS error while setting default mail app"
            );
            return false;
        }
    }
}

void hearth_macos_default_mail_free_string(char *ptr) {
    if (ptr != NULL) {
        free(ptr);
    }
}
