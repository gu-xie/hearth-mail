#import <Contacts/Contacts.h>
#import <Foundation/Foundation.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

// Status codes matching Rust `MacOsContactsPermission`:
// 0 = not_determined
// 1 = restricted
// 2 = denied
// 3 = authorized
static int32_t hearth_map_cn_auth_status(CNAuthorizationStatus status) {
    switch (status) {
        case CNAuthorizationStatusNotDetermined:
            return 0;
        case CNAuthorizationStatusRestricted:
            return 1;
        case CNAuthorizationStatusDenied:
            return 2;
        case CNAuthorizationStatusAuthorized:
            return 3;
        default:
            return 2;
    }
}

static char *hearth_strdup_nsstring(NSString *str) {
    if (str == nil) {
        return NULL;
    }
    const char *utf8 = [str UTF8String];
    if (utf8 == NULL) {
        return NULL;
    }
    return strdup(utf8);
}

static void hearth_set_out_error(char **out_error, NSString *message) {
    if (out_error == NULL) {
        return;
    }
    *out_error = hearth_strdup_nsstring(message);
}

// Read-only TCC status check. Never triggers a macOS permission prompt.
int32_t hearth_macos_contacts_authorization_status(void) {
    @autoreleasepool {
        @try {
            CNAuthorizationStatus status =
                [CNContactStore authorizationStatusForEntityType:CNEntityTypeContacts];
            return hearth_map_cn_auth_status(status);
        } @catch (NSException *exception) {
            (void)exception;
            return 2;
        }
    }
}

// Requests Contacts permission ONLY when called from the user's explicit toggle-on action.
// Must be invoked from a background worker thread (blocks on dispatch semaphore until the
// user responds to the macOS prompt).
int32_t hearth_macos_contacts_request_access(void) {
    @autoreleasepool {
        @try {
            CNAuthorizationStatus current =
                [CNContactStore authorizationStatusForEntityType:CNEntityTypeContacts];
            if (current != CNAuthorizationStatusNotDetermined) {
                return hearth_map_cn_auth_status(current);
            }

            CNContactStore *store = [[CNContactStore alloc] init];
            dispatch_semaphore_t sem = dispatch_semaphore_create(0);
            __block BOOL callback_granted = NO;

            [store requestAccessForEntityType:CNEntityTypeContacts
                            completionHandler:^(BOOL granted, NSError *error) {
                                (void)error;
                                callback_granted = granted;
                                dispatch_semaphore_signal(sem);
                            }];

            dispatch_time_t timeout =
                dispatch_time(DISPATCH_TIME_NOW, (int64_t)(120 * NSEC_PER_SEC));
            long waited = dispatch_semaphore_wait(sem, timeout);
            (void)waited;

            CNAuthorizationStatus updated =
                [CNContactStore authorizationStatusForEntityType:CNEntityTypeContacts];
            if (updated == CNAuthorizationStatusAuthorized || callback_granted) {
                return 3;
            }
            return hearth_map_cn_auth_status(updated);
        } @catch (NSException *exception) {
            (void)exception;
            return 2;
        }
    }
}

// Fetches ONLY contact display names and email addresses as a UTF-8 JSON array of
// `{ "display_name": string|null, "emails": string[] }`.
// Never prompts for permission; returns NULL with `*out_error` if not authorized.
// Never logs contact names or email addresses.
char *hearth_macos_contacts_fetch_json(char **out_error) {
    @autoreleasepool {
        if (out_error != NULL) {
            *out_error = NULL;
        }
        @try {
            CNAuthorizationStatus status =
                [CNContactStore authorizationStatusForEntityType:CNEntityTypeContacts];
            if (status != CNAuthorizationStatusAuthorized) {
                hearth_set_out_error(out_error, @"macOS Contacts access is not authorized");
                return NULL;
            }

            CNContactStore *store = [[CNContactStore alloc] init];
            id<CNKeyDescriptor> fullNameDescriptor =
                [CNContactFormatter descriptorForRequiredKeysForStyle:CNContactFormatterStyleFullName];
            NSArray<id<CNKeyDescriptor>> *keys = @[
                fullNameDescriptor,
                CNContactGivenNameKey,
                CNContactMiddleNameKey,
                CNContactFamilyNameKey,
                CNContactNicknameKey,
                CNContactOrganizationNameKey,
                CNContactEmailAddressesKey,
            ];

            CNContactFetchRequest *request =
                [[CNContactFetchRequest alloc] initWithKeysToFetch:keys];
            NSMutableArray<NSDictionary *> *cards = [NSMutableArray array];
            NSError *fetchError = nil;

            BOOL ok = [store enumerateContactsWithFetchRequest:request
                                                         error:&fetchError
                                                    usingBlock:^(CNContact *contact, BOOL *stop) {
                (void)stop;
                if (contact.emailAddresses == nil || [contact.emailAddresses count] == 0) {
                    return;
                }

                NSMutableArray<NSString *> *emails = [NSMutableArray array];
                for (CNLabeledValue<NSString *> *labeled in contact.emailAddresses) {
                    if (![labeled.value isKindOfClass:[NSString class]]) {
                        continue;
                    }
                    NSString *trimmed = [labeled.value
                        stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
                    if ([trimmed length] > 0) {
                        [emails addObject:trimmed];
                    }
                }
                if ([emails count] == 0) {
                    return;
                }

                NSString *displayName =
                    [CNContactFormatter stringFromContact:contact
                                                    style:CNContactFormatterStyleFullName];
                if (displayName != nil) {
                    displayName = [displayName
                        stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
                }
                if (displayName == nil || [displayName length] == 0) {
                    NSString *org = [contact.organizationName
                        stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
                    if (org != nil && [org length] > 0) {
                        displayName = org;
                    }
                }
                if (displayName == nil || [displayName length] == 0) {
                    NSString *nick = [contact.nickname
                        stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
                    if (nick != nil && [nick length] > 0) {
                        displayName = nick;
                    }
                }

                id nameVal = (displayName != nil && [displayName length] > 0)
                    ? displayName
                    : [NSNull null];
                [cards addObject:@{
                    @"display_name": nameVal,
                    @"emails": emails,
                }];
            }];

            if (!ok) {
                hearth_set_out_error(out_error, @"Failed to read macOS Contacts");
                return NULL;
            }

            NSError *jsonError = nil;
            NSData *jsonData = [NSJSONSerialization dataWithJSONObject:cards
                                                               options:0
                                                                 error:&jsonError];
            if (jsonData == nil) {
                hearth_set_out_error(out_error, @"Failed to encode macOS Contacts payload");
                return NULL;
            }

            NSString *jsonStr = [[NSString alloc] initWithData:jsonData
                                                      encoding:NSUTF8StringEncoding];
            if (jsonStr == nil) {
                hearth_set_out_error(out_error, @"Failed to encode macOS Contacts UTF-8 string");
                return NULL;
            }

            return hearth_strdup_nsstring(jsonStr);
        } @catch (NSException *exception) {
            (void)exception;
            hearth_set_out_error(out_error, @"Unexpected error while reading macOS Contacts");
            return NULL;
        }
    }
}

void hearth_macos_contacts_free_string(char *ptr) {
    if (ptr != NULL) {
        free(ptr);
    }
}
