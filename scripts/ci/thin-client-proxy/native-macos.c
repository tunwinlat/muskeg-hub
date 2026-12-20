#include <CoreFoundation/CoreFoundation.h>
#include <SystemConfiguration/SystemConfiguration.h>
#include <poll.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>

static Boolean matches(CFDictionaryRef proxies, CFNumberRef enabled, CFStringRef url) {
    if (!proxies) return false;
    CFTypeRef actualEnabled = CFDictionaryGetValue(proxies, kSCPropNetProxiesProxyAutoConfigEnable);
    CFTypeRef actualUrl = CFDictionaryGetValue(proxies, kSCPropNetProxiesProxyAutoConfigURLString);
    return actualEnabled && actualUrl && CFEqual(actualEnabled, enabled) && CFEqual(actualUrl, url);
}

int main(int argc, char **argv) {
    bool checkOnly = argc == 3 && strcmp(argv[1], "--check") == 0;
    if ((!checkOnly && argc != 2) || strncmp(argv[argc - 1], "http://127.0.0.1:", 17) != 0) return 2;
    CFStringRef url = CFStringCreateWithCString(NULL, argv[argc - 1], kCFStringEncodingUTF8);
    int one = 1;
    CFNumberRef enabled = CFNumberCreate(NULL, kCFNumberIntType, &one);
    if (checkOnly) {
        CFDictionaryRef visible = SCDynamicStoreCopyProxies(NULL);
        Boolean verified = matches(visible, enabled, url);
        if (visible) CFRelease(visible);
        CFRelease(enabled);
        CFRelease(url);
        fprintf(stderr, "Unprivileged SCDynamicStoreCopyProxies: %s\n",
                verified ? "fixture visible" : "fixture absent");
        return verified ? 0 : 1;
    }
    SCDynamicStoreRef store = SCDynamicStoreCreate(NULL, CFSTR("CI native proxy fixture"), NULL, NULL);
    if (!store) return 2;
    CFStringRef key = SCDynamicStoreKeyCreateProxies(NULL);
    CFPropertyListRef previous = SCDynamicStoreCopyValue(store, key);
    const void *keys[] = {kSCPropNetProxiesProxyAutoConfigEnable, kSCPropNetProxiesProxyAutoConfigURLString};
    const void *values[] = {enabled, url};
    CFDictionaryRef fixture = CFDictionaryCreate(
        NULL, keys, values, 2, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    Boolean written = previous ? SCDynamicStoreSetValue(store, key, fixture)
                               : SCDynamicStoreAddTemporaryValue(store, key, fixture);
    if (!written) {
        fprintf(stderr, "Dynamic store write denied or unavailable (SCError %d)\n", SCError());
        return 1;
    }
    CFDictionaryRef visible = SCDynamicStoreCopyProxies(NULL);
    Boolean verified = matches(visible, enabled, url);
    if (visible) CFRelease(visible);
    if (verified) {
        puts("ready");
        fflush(stdout);
        // EOF on parent exit or a hard time limit bounds the fixture's lifetime.
        struct pollfd parent = {.fd = 0, .events = POLLIN};
        poll(&parent, 1, 65000);
    } else {
        fputs("Independent SCDynamicStoreCopyProxies read did not match fixture\n", stderr);
    }

    // Restore only while we still own the exact fixture value. The absent-key
    // case is removed by configd on session closure.
    CFPropertyListRef current = SCDynamicStoreCopyValue(store, key);
    if (previous && current && CFEqual(current, fixture)) {
        if (!SCDynamicStoreSetValue(store, key, previous)) {
            fputs("Could not restore original dynamic store value\n", stderr);
            return 1;
        }
    }
    if (current) CFRelease(current);
    CFRelease(store);
    // A fresh session confirms restoration without emitting any settings.
    SCDynamicStoreRef check = SCDynamicStoreCreate(NULL, CFSTR("CI restoration check"), NULL, NULL);
    if (!check) return 2;
    CFPropertyListRef restored = SCDynamicStoreCopyValue(check, key);
    Boolean equal = previous ? restored && CFEqual(restored, previous) : !restored;
    if (equal) {
        fprintf(stderr, "Volatile dynamic store restored (%s)\n", previous ? "previous value verified" : "temporary key absent");
    }
    if (restored) CFRelease(restored);
    if (previous) CFRelease(previous);
    CFRelease(check);
    CFRelease(fixture);
    CFRelease(enabled);
    CFRelease(url);
    CFRelease(key);
    return verified && equal ? 0 : 1;
}
