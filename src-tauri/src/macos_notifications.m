#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>
#include <stdbool.h>
#include <stdint.h>

typedef void (*HearthNotificationClickCallback)(const char *thread_id, const char *account_id);
typedef void (*HearthScheduledNotificationClickCallback)(const char *queue_id, const char *account_id);

static HearthNotificationClickCallback g_click_callback = NULL;
static HearthScheduledNotificationClickCallback g_scheduled_click_callback = NULL;

static NSString *const kHearthVerificationCodeCategory = @"HEARTH_VERIFICATION_CODE";
static NSString *const kHearthCopyVerificationCodeAction = @"HEARTH_COPY_VERIFICATION_CODE";

static void hearth_copy_nsstring_to_pasteboard(NSString *text) {
    if (text == nil || [text length] == 0) {
        return;
    }
    NSString *copyText = [text copy];
    if ([NSThread isMainThread]) {
        NSPasteboard *pb = [NSPasteboard generalPasteboard];
        [pb clearContents];
        [pb setString:copyText forType:NSPasteboardTypeString];
    } else {
        dispatch_async(dispatch_get_main_queue(), ^{
            NSPasteboard *pb = [NSPasteboard generalPasteboard];
            [pb clearContents];
            [pb setString:copyText forType:NSPasteboardTypeString];
        });
    }
}

@interface HearthNotificationDelegate : NSObject <UNUserNotificationCenterDelegate>
@end

@implementation HearthNotificationDelegate

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions options))completionHandler {
    (void)center;
    (void)notification;
    if (@available(macOS 11.0, *)) {
        completionHandler(
            UNNotificationPresentationOptionBanner
            | UNNotificationPresentationOptionList
            | UNNotificationPresentationOptionSound
        );
    } else {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        completionHandler(
            UNNotificationPresentationOptionAlert
            | UNNotificationPresentationOptionSound
        );
#pragma clang diagnostic pop
    }
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
didReceiveNotificationResponse:(UNNotificationResponse *)response
         withCompletionHandler:(void (^)(void))completionHandler {
    (void)center;
    @try {
        if ([response.actionIdentifier isEqualToString:kHearthCopyVerificationCodeAction]) {
            NSDictionary *userInfo = response.notification.request.content.userInfo;
            if ([userInfo isKindOfClass:[NSDictionary class]]) {
                id rawCode = userInfo[@"verification_code"];
                if ([rawCode isKindOfClass:[NSString class]]) {
                    NSString *code = (NSString *)rawCode;
                    if ([code length] > 0) {
                        hearth_copy_nsstring_to_pasteboard(code);
                    }
                }
            }
        } else if ([response.actionIdentifier isEqualToString:UNNotificationDefaultActionIdentifier]) {
            NSDictionary *userInfo = response.notification.request.content.userInfo;
            NSString *threadId = nil;
            NSString *queueId = nil;
            NSString *accountId = nil;

            if ([userInfo isKindOfClass:[NSDictionary class]]) {
                id rawThread = userInfo[@"thread_id"];
                if ([rawThread isKindOfClass:[NSString class]]) {
                    threadId = (NSString *)rawThread;
                }
                id rawQueue = userInfo[@"queue_id"];
                if ([rawQueue isKindOfClass:[NSString class]]) {
                    queueId = (NSString *)rawQueue;
                }
                id rawAccount = userInfo[@"account_id"];
                if ([rawAccount isKindOfClass:[NSString class]]) {
                    accountId = (NSString *)rawAccount;
                }
            }

            dispatch_async(dispatch_get_main_queue(), ^{
                if (@available(macOS 14.0, *)) {
                    [[NSApplication sharedApplication] activate];
                } else {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
                    [[NSApplication sharedApplication] activateIgnoringOtherApps:YES];
#pragma clang diagnostic pop
                }
            });

            if (queueId != nil && [queueId length] > 0) {
                HearthScheduledNotificationClickCallback schedCb = g_scheduled_click_callback;
                if (schedCb != NULL) {
                    const char *cQueue = [queueId UTF8String];
                    const char *cAccount = accountId != nil ? [accountId UTF8String] : "";
                    schedCb(cQueue != NULL ? cQueue : "", cAccount != NULL ? cAccount : "");
                }
            } else {
                HearthNotificationClickCallback cb = g_click_callback;
                if (cb != NULL) {
                    const char *cThread = threadId != nil ? [threadId UTF8String] : "";
                    const char *cAccount = accountId != nil ? [accountId UTF8String] : "";
                    cb(cThread != NULL ? cThread : "", cAccount != NULL ? cAccount : "");
                }
            }
        }
    } @catch (NSException *exception) {
        (void)exception;
    }
    completionHandler();
}

@end

static HearthNotificationDelegate *g_delegate = nil;

static BOOL hearth_is_bundled_app(void) {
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

static UNUserNotificationCenter *hearth_notification_center_if_available(void) {
    if (!hearth_is_bundled_app()) {
        return nil;
    }
    @try {
        return [UNUserNotificationCenter currentNotificationCenter];
    } @catch (NSException *exception) {
        (void)exception;
        return nil;
    }
}

bool hearth_macos_notifications_is_bundled(void) {
    @autoreleasepool {
        return hearth_is_bundled_app() ? true : false;
    }
}

bool hearth_macos_notifications_install_delegate(HearthNotificationClickCallback callback) {
    @autoreleasepool {
        g_click_callback = callback;
        UNUserNotificationCenter *center = hearth_notification_center_if_available();
        if (center == nil) {
            return false;
        }
        if (g_delegate == nil) {
            g_delegate = [[HearthNotificationDelegate alloc] init];
        }
        center.delegate = g_delegate;

        // Register the background "Copy Code" action category so clicking it copies the
        // verification code straight to NSPasteboard without activating Hearth Mail.
        UNNotificationAction *copyAction = [UNNotificationAction
            actionWithIdentifier:kHearthCopyVerificationCodeAction
                           title:@"Copy Code"
                         options:UNNotificationActionOptionNone];
        UNNotificationCategory *otpCategory = [UNNotificationCategory
            categoryWithIdentifier:kHearthVerificationCodeCategory
                           actions:@[copyAction]
                 intentIdentifiers:@[]
                           options:UNNotificationCategoryOptionNone];
        [center setNotificationCategories:[NSSet setWithObject:otpCategory]];
        return true;
    }
}

void hearth_macos_notifications_set_scheduled_click_callback(
    HearthScheduledNotificationClickCallback callback
) {
    g_scheduled_click_callback = callback;
}

bool hearth_macos_notifications_request_permission_if_not_determined(void) {
    @autoreleasepool {
        UNUserNotificationCenter *center = hearth_notification_center_if_available();
        if (center == nil) {
            return false;
        }
        [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
            if (settings.authorizationStatus == UNAuthorizationStatusNotDetermined) {
                UNAuthorizationOptions options =
                    UNAuthorizationOptionAlert
                    | UNAuthorizationOptionSound
                    | UNAuthorizationOptionBadge;
                [center requestAuthorizationWithOptions:options
                                      completionHandler:^(BOOL granted, NSError *error) {
                                          (void)granted;
                                          (void)error;
                                      }];
            }
        }];
        return true;
    }
}

bool hearth_macos_copy_text_to_clipboard(const char *text) {
    @autoreleasepool {
        if (text == NULL || text[0] == '\0') {
            return false;
        }
        NSString *nsText = [NSString stringWithUTF8String:text];
        if (nsText == nil || [nsText length] == 0) {
            return false;
        }
        hearth_copy_nsstring_to_pasteboard(nsText);
        return true;
    }
}

bool hearth_macos_notifications_deliver(
    const char *identifier,
    const char *title,
    const char *subtitle,
    const char *body,
    const char *thread_id,
    const char *account_id,
    const char *verification_code
) {
    @autoreleasepool {
        if (identifier == NULL || title == NULL || body == NULL) {
            return false;
        }
        UNUserNotificationCenter *center = hearth_notification_center_if_available();
        if (center == nil) {
            return false;
        }

        NSString *nsIdentifier = [NSString stringWithUTF8String:identifier];
        NSString *nsTitle = [NSString stringWithUTF8String:title];
        NSString *nsBody = [NSString stringWithUTF8String:body];
        if (nsIdentifier == nil || [nsIdentifier length] == 0 || nsTitle == nil || nsBody == nil) {
            return false;
        }

        UNMutableNotificationContent *content = [[UNMutableNotificationContent alloc] init];
        content.title = nsTitle;
        content.body = nsBody;
        content.sound = [UNNotificationSound defaultSound];

        if (subtitle != NULL && subtitle[0] != '\0') {
            NSString *nsSubtitle = [NSString stringWithUTF8String:subtitle];
            if (nsSubtitle != nil && [nsSubtitle length] > 0) {
                content.subtitle = nsSubtitle;
            }
        }

        NSMutableDictionary *userInfo = [NSMutableDictionary dictionary];
        if (thread_id != NULL && thread_id[0] != '\0') {
            NSString *nsThreadId = [NSString stringWithUTF8String:thread_id];
            if (nsThreadId != nil && [nsThreadId length] > 0) {
                content.threadIdentifier = nsThreadId;
                userInfo[@"thread_id"] = nsThreadId;
            }
        }
        if (account_id != NULL && account_id[0] != '\0') {
            NSString *nsAccountId = [NSString stringWithUTF8String:account_id];
            if (nsAccountId != nil && [nsAccountId length] > 0) {
                userInfo[@"account_id"] = nsAccountId;
            }
        }
        if (verification_code != NULL && verification_code[0] != '\0') {
            NSString *nsCode = [NSString stringWithUTF8String:verification_code];
            if (nsCode != nil && [nsCode length] > 0) {
                content.categoryIdentifier = kHearthVerificationCodeCategory;
                userInfo[@"verification_code"] = nsCode;
            }
        }
        if ([userInfo count] > 0) {
            content.userInfo = userInfo;
        }

        UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:nsIdentifier
                                                                              content:content
                                                                              trigger:nil];
        [center addNotificationRequest:request
                 withCompletionHandler:^(NSError *error) {
                     (void)error;
                 }];
        return true;
    }
}

bool hearth_macos_notifications_deliver_scheduled(
    const char *identifier,
    const char *title,
    const char *subtitle,
    const char *body,
    const char *queue_id,
    const char *account_id,
    bool quiet,
    bool wait_sync
) {
    @autoreleasepool {
        if (identifier == NULL || title == NULL || body == NULL) {
            return false;
        }
        UNUserNotificationCenter *center = hearth_notification_center_if_available();
        if (center == nil) {
            return false;
        }

        NSString *nsIdentifier = [NSString stringWithUTF8String:identifier];
        NSString *nsTitle = [NSString stringWithUTF8String:title];
        NSString *nsBody = [NSString stringWithUTF8String:body];
        if (nsIdentifier == nil || [nsIdentifier length] == 0 || nsTitle == nil || nsBody == nil) {
            return false;
        }

        UNMutableNotificationContent *content = [[UNMutableNotificationContent alloc] init];
        content.title = nsTitle;
        content.body = nsBody;
        if (!quiet) {
            content.sound = [UNNotificationSound defaultSound];
        }

        if (subtitle != NULL && subtitle[0] != '\0') {
            NSString *nsSubtitle = [NSString stringWithUTF8String:subtitle];
            if (nsSubtitle != nil && [nsSubtitle length] > 0) {
                content.subtitle = nsSubtitle;
            }
        }

        NSMutableDictionary *userInfo = [NSMutableDictionary dictionary];
        if (queue_id != NULL && queue_id[0] != '\0') {
            NSString *nsQueueId = [NSString stringWithUTF8String:queue_id];
            if (nsQueueId != nil && [nsQueueId length] > 0) {
                userInfo[@"queue_id"] = nsQueueId;
            }
        }
        if (account_id != NULL && account_id[0] != '\0') {
            NSString *nsAccountId = [NSString stringWithUTF8String:account_id];
            if (nsAccountId != nil && [nsAccountId length] > 0) {
                userInfo[@"account_id"] = nsAccountId;
            }
        }
        if ([userInfo count] > 0) {
            content.userInfo = userInfo;
        }

        UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:nsIdentifier
                                                                              content:content
                                                                              trigger:nil];
        if (!wait_sync) {
            [center addNotificationRequest:request
                     withCompletionHandler:^(NSError *error) {
                         (void)error;
                     }];
            return true;
        }

        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        __block BOOL delivered = NO;
        [center addNotificationRequest:request
                 withCompletionHandler:^(NSError *error) {
                     delivered = (error == nil);
                     dispatch_semaphore_signal(sem);
                 }];
        dispatch_time_t timeout = dispatch_time(DISPATCH_TIME_NOW, (int64_t)(2 * NSEC_PER_SEC));
        long waited = dispatch_semaphore_wait(sem, timeout);
        return (waited == 0 && delivered) ? true : false;
    }
}
