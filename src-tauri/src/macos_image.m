#import <CoreFoundation/CoreFoundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <ImageIO/ImageIO.h>
#include <limits.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

static char *hearth_image_strdup(NSString *str) {
    if (str == nil) {
        return NULL;
    }
    const char *utf8 = [str UTF8String];
    if (utf8 == NULL) {
        return NULL;
    }
    return strdup(utf8);
}

static void hearth_image_set_error(char **out_error, NSString *message) {
    if (out_error == NULL) {
        return;
    }
    *out_error = hearth_image_strdup(message);
}

// Decodes an in-memory HEIC/HEIF image using macOS ImageIO, applies any EXIF
// orientation transform, strips all metadata (EXIF/GPS/TIFF/IPTC), and encodes
// to JPEG purely in memory (zero temp files on disk).
//
// Returns true on success and populates `*out_data` (malloc'd) and `*out_len`.
// Caller frees `*out_data` with `hearth_macos_image_free_bytes`.
// Returns false on error and optionally populates `*out_error` (caller frees
// with `hearth_macos_image_free_string`).
bool hearth_macos_convert_heic_to_jpeg(
    const uint8_t *input_bytes,
    size_t input_len,
    double quality,
    uint8_t **out_data,
    size_t *out_len,
    char **out_error
) {
    @autoreleasepool {
        if (out_data != NULL) {
            *out_data = NULL;
        }
        if (out_len != NULL) {
            *out_len = 0;
        }
        if (out_error != NULL) {
            *out_error = NULL;
        }

        if (input_bytes == NULL || input_len == 0 || out_data == NULL || out_len == NULL) {
            hearth_image_set_error(out_error, @"Invalid input arguments for HEIC conversion.");
            return false;
        }
        if (input_len > (size_t)LONG_MAX) {
            hearth_image_set_error(out_error, @"Image input exceeds maximum supported length.");
            return false;
        }

        double clamped_quality = quality;
        if (clamped_quality < 0.1) {
            clamped_quality = 0.1;
        } else if (clamped_quality > 1.0) {
            clamped_quality = 1.0;
        }

        CFDataRef inputData = NULL;
        CGImageSourceRef source = NULL;
        CFDictionaryRef props = NULL;
        CGImageRef image = NULL;
        CFMutableDataRef outputData = NULL;
        CGImageDestinationRef dest = NULL;
        bool ok = false;

        @try {
            inputData = CFDataCreateWithBytesNoCopy(
                kCFAllocatorDefault,
                input_bytes,
                (CFIndex)input_len,
                kCFAllocatorNull
            );
            if (inputData == NULL) {
                hearth_image_set_error(out_error, @"Failed to wrap HEIC bytes in CFData.");
                goto cleanup;
            }

            source = CGImageSourceCreateWithData(inputData, NULL);
            if (source == NULL || CGImageSourceGetCount(source) == 0) {
                hearth_image_set_error(out_error, @"Could not decode HEIC image data.");
                goto cleanup;
            }

            NSInteger maxDim = 0;
            props = CGImageSourceCopyPropertiesAtIndex(source, 0, NULL);
            if (props != NULL) {
                NSDictionary *dict = (__bridge NSDictionary *)props;
                NSNumber *wNum = dict[(__bridge NSString *)kCGImagePropertyPixelWidth];
                NSNumber *hNum = dict[(__bridge NSString *)kCGImagePropertyPixelHeight];
                NSInteger w = wNum != nil ? [wNum integerValue] : 0;
                NSInteger h = hNum != nil ? [hNum integerValue] : 0;
                maxDim = w > h ? w : h;
            }

            if (maxDim > 0) {
                NSDictionary *thumbOptions = @{
                    (__bridge NSString *)kCGImageSourceCreateThumbnailFromImageAlways: @YES,
                    (__bridge NSString *)kCGImageSourceCreateThumbnailWithTransform: @YES,
                    (__bridge NSString *)kCGImageSourceShouldCacheImmediately: @YES,
                    (__bridge NSString *)kCGImageSourceThumbnailMaxPixelSize: @(maxDim),
                };
                image = CGImageSourceCreateThumbnailAtIndex(
                    source,
                    0,
                    (__bridge CFDictionaryRef)thumbOptions
                );
            }
            if (image == NULL) {
                image = CGImageSourceCreateImageAtIndex(source, 0, NULL);
            }
            if (image == NULL) {
                hearth_image_set_error(out_error, @"Failed to render HEIC image frame.");
                goto cleanup;
            }

            outputData = CFDataCreateMutable(kCFAllocatorDefault, 0);
            if (outputData == NULL) {
                hearth_image_set_error(out_error, @"Failed to allocate JPEG output buffer.");
                goto cleanup;
            }

            dest = CGImageDestinationCreateWithData(outputData, CFSTR("public.jpeg"), 1, NULL);
            if (dest == NULL) {
                hearth_image_set_error(out_error, @"Failed to initialize JPEG encoder.");
                goto cleanup;
            }

            // Write only compression quality so all EXIF/GPS/camera metadata is stripped.
            NSDictionary *destOptions = @{
                (__bridge NSString *)kCGImageDestinationLossyCompressionQuality: @(clamped_quality),
            };
            CGImageDestinationAddImage(dest, image, (__bridge CFDictionaryRef)destOptions);
            if (!CGImageDestinationFinalize(dest)) {
                hearth_image_set_error(out_error, @"Failed to finalize JPEG encoding.");
                goto cleanup;
            }

            CFIndex outLen = CFDataGetLength(outputData);
            if (outLen <= 0) {
                hearth_image_set_error(out_error, @"Encoded JPEG output was empty.");
                goto cleanup;
            }

            uint8_t *buf = (uint8_t *)malloc((size_t)outLen);
            if (buf == NULL) {
                hearth_image_set_error(out_error, @"Out of memory copying JPEG output.");
                goto cleanup;
            }
            memcpy(buf, CFDataGetBytePtr(outputData), (size_t)outLen);
            *out_data = buf;
            *out_len = (size_t)outLen;
            ok = true;
        } @catch (NSException *exception) {
            hearth_image_set_error(
                out_error,
                exception.reason ?: @"Unexpected macOS ImageIO exception during HEIC conversion."
            );
            ok = false;
        }

    cleanup:
        if (dest != NULL) {
            CFRelease(dest);
        }
        if (outputData != NULL) {
            CFRelease(outputData);
        }
        if (image != NULL) {
            CGImageRelease(image);
        }
        if (props != NULL) {
            CFRelease(props);
        }
        if (source != NULL) {
            CFRelease(source);
        }
        if (inputData != NULL) {
            CFRelease(inputData);
        }
        return ok;
    }
}

void hearth_macos_image_free_bytes(uint8_t *ptr) {
    if (ptr != NULL) {
        free(ptr);
    }
}

void hearth_macos_image_free_string(char *ptr) {
    if (ptr != NULL) {
        free(ptr);
    }
}
