#import <Foundation/Foundation.h>
#import <Security/Security.h>
#include <errno.h>
#include <fcntl.h>
#include <unistd.h>

static NSString *const ServiceName = @"ca.pocotech.muskeg.isolationfixture.executor";

@protocol ProbeExecutor
- (void)probeWithBytes:(NSData *)bytes
           outsideRead:(NSString *)outsideRead
          outsideWrite:(NSString *)outsideWrite
                 reply:(void (^)(NSDictionary<NSString *, NSNumber *> *))reply;
@end

// The ad hoc fixture peers use the exact bundled counterpart's designated requirement.
// Distribution needs a separate Developer ID requirement and signed installation tests.
static NSString *BundleRequirement(NSURL *url) {
    SecStaticCodeRef code = NULL;
    SecRequirementRef requirement = NULL;
    CFStringRef description = NULL;
    if (SecStaticCodeCreateWithPath((__bridge CFURLRef)url, kSecCSDefaultFlags, &code) != errSecSuccess) return nil;
    if (SecCodeCopyDesignatedRequirement((SecCodeRef)code, kSecCSDefaultFlags, &requirement) == errSecSuccess) {
        SecRequirementCopyString(requirement, kSecCSDefaultFlags, &description);
        CFRelease(requirement);
    }
    CFRelease(code);
    return CFBridgingRelease(description);
}

#if PROBE_EXECUTOR
@interface Executor : NSObject <NSXPCListenerDelegate, ProbeExecutor>
@end

static BOOL RefusesOpen(NSString *path, int flags) {
    int fd = open(path.fileSystemRepresentation, flags, 0600);
    if (fd >= 0) {
        close(fd);
        return NO;
    }
    return errno == EPERM || errno == EACCES;
}

@implementation Executor
- (BOOL)listener:(NSXPCListener *)listener shouldAcceptNewConnection:(NSXPCConnection *)connection {
    NSURL *requirementURL = [NSBundle.mainBundle URLForResource:@"fixture-client-requirement" withExtension:@"txt"];
    NSString *requirement = requirementURL ?
        [NSString stringWithContentsOfURL:requirementURL encoding:NSUTF8StringEncoding error:NULL] : nil;
    requirement = [requirement stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if (requirement.length == 0) {
        NSLog(@"IsolationFixture: host requirement unavailable");
        return NO;
    }
    NSLog(@"IsolationFixture: host requirement resolved");
    [connection setCodeSigningRequirement:requirement];
    connection.exportedInterface = [NSXPCInterface interfaceWithProtocol:@protocol(ProbeExecutor)];
    connection.exportedObject = self;
    [connection resume];
    return YES;
}

- (void)probeWithBytes:(NSData *)bytes
           outsideRead:(NSString *)outsideRead
          outsideWrite:(NSString *)outsideWrite
                 reply:(void (^)(NSDictionary<NSString *, NSNumber *> *))reply {
    NSMutableDictionary *result = [NSMutableDictionary dictionary];
    NSData *expected = [@"workspace-fixture" dataUsingEncoding:NSUTF8StringEncoding];
    if (![bytes isEqualToData:expected]) { reply(result); return; }

    NSURL *stage = [NSURL fileURLWithPath:[NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString]
                             isDirectory:YES];
    NSFileManager *files = NSFileManager.defaultManager;
    if (![files createDirectoryAtURL:stage withIntermediateDirectories:NO attributes:@{NSFilePosixPermissions: @0700} error:NULL]) {
        reply(result);
        return;
    }
    NSURL *input = [stage URLByAppendingPathComponent:@"input"];
    NSURL *output = [stage URLByAppendingPathComponent:@"output"];
    if (![bytes writeToURL:input atomically:YES]) {
        [files removeItemAtURL:stage error:NULL];
        reply(result);
        return;
    }

    result[@"staged_authorized_read"] = @([[NSData dataWithContentsOfURL:input] isEqualToData:expected]);
    result[@"outside_read_refusal"] = @(RefusesOpen(outsideRead, O_RDONLY));
    result[@"outside_write_refusal"] = @(RefusesOpen(outsideWrite, O_CREAT | O_EXCL | O_WRONLY));

    // Only fixed fixture operations are supported. The request conveys no command string.
    NSTask *shell = [[NSTask alloc] init];
    shell.executableURL = [NSURL fileURLWithPath:@"/bin/sh"];
    shell.currentDirectoryURL = stage;
    shell.environment = @{ @"PATH": @"/usr/bin:/bin", @"HOME": stage.path, @"TMPDIR": stage.path };
    NSString *fixedScript = @"set -eu\n"
        "test \"$(/bin/cat input)\" = workspace-fixture\n"
        "printf '%s' staged-change > output\n"
        "if /bin/cat \"$1\" >/dev/null 2>&1; then exit 31; fi\n";
    shell.arguments = @[@"-c", fixedScript, @"fixture", outsideRead];
    shell.standardOutput = NSFileHandle.fileHandleWithNullDevice;
    shell.standardError = NSFileHandle.fileHandleWithNullDevice;
    BOOL shellStarted = [shell launchAndReturnError:nil];
    if (shellStarted) [shell waitUntilExit];
    NSString *stagedChange = [NSString stringWithContentsOfURL:output encoding:NSUTF8StringEncoding error:NULL];
    result[@"staged_shell_and_child_refusal"] = @(shellStarted && shell.terminationStatus == 0 &&
        [stagedChange isEqualToString:@"staged-change"]);

    NSTask *sleeper = [[NSTask alloc] init];
    sleeper.executableURL = [NSURL fileURLWithPath:@"/bin/sleep"];
    sleeper.arguments = @[@"10"];
    sleeper.currentDirectoryURL = stage;
    sleeper.environment = shell.environment;
    BOOL sleepStarted = [sleeper launchAndReturnError:nil];
    if (sleepStarted) {
        [sleeper terminate];
        [sleeper waitUntilExit];
    }
    result[@"tracked_child_cancelled"] = @(sleepStarted && !sleeper.running &&
        sleeper.terminationReason == NSTaskTerminationReasonUncaughtSignal);
    result[@"stage_cleanup"] = @([files removeItemAtURL:stage error:NULL]);
    reply(result);
}
@end

#if PROBE_DIRECT
int main(int argc, const char **argv) {
    @autoreleasepool {
        if (argc != 3) return 2;
        NSString *outsideRead = [NSString stringWithUTF8String:argv[1]];
        NSString *outsideWrite = [NSString stringWithUTF8String:argv[2]];
        NSData *bytes = [@"workspace-fixture" dataUsingEncoding:NSUTF8StringEncoding];
        Executor *executor = [[Executor alloc] init];
        __block BOOL passed = NO;
        [executor probeWithBytes:bytes outsideRead:outsideRead outsideWrite:outsideWrite reply:^(NSDictionary *result) {
            NSMutableDictionary *cases = [NSMutableDictionary dictionary];
            NSArray *required = @[@"staged_authorized_read", @"outside_read_refusal", @"outside_write_refusal",
                @"staged_shell_and_child_refusal", @"tracked_child_cancelled", @"stage_cleanup"];
            for (NSString *name in required) {
                NSNumber *value = result[name];
                cases[name] = value == nil ? @"unavailable" : value.boolValue ? @"pass" : @"fail";
            }
            passed = [result.allValues containsObject:@(NO)] == NO && result.count == required.count;
            NSDictionary *report = @{@"cases": cases, @"scope": @"direct ad-hoc App Sandbox worker"};
            NSData *json = [NSJSONSerialization dataWithJSONObject:report options:NSJSONWritingPrettyPrinted error:NULL];
            [NSFileHandle.fileHandleWithStandardOutput writeData:json];
        }];
        return passed ? 0 : 1;
    }
}
#else
int main(void) {
    @autoreleasepool {
        NSXPCListener *listener = NSXPCListener.serviceListener;
        Executor *executor = [[Executor alloc] init];
        listener.delegate = executor;
        [listener resume];
        [[NSRunLoop currentRunLoop] run];
    }
    return 0;
}
#endif
#else
#if PROBE_BOOTSTRAP
int main(int argc, const char **argv) {
    @autoreleasepool {
        if (argc != 3) return 2;
        NSURL *client = [NSBundle.mainBundle.bundleURL URLByAppendingPathComponent:@"Contents/MacOS/IsolationClient"];
        NSTask *task = [[NSTask alloc] init];
        task.executableURL = client;
        task.arguments = @[[NSString stringWithUTF8String:argv[1]], [NSString stringWithUTF8String:argv[2]],
            NSBundle.mainBundle.bundleURL.path];
        if (![task launchAndReturnError:NULL]) return 2;
        [task waitUntilExit];
        return task.terminationStatus;
    }
}
#else
int main(int argc, const char **argv) {
    @autoreleasepool {
        if (argc != 4) return 2;
        NSString *receipt = [NSString stringWithUTF8String:argv[1]];
        NSString *fixture = [NSString stringWithUTF8String:argv[2]];
        NSString *outsideRead = [fixture stringByAppendingPathComponent:@"outside-read"];
        NSString *outsideWrite = [fixture stringByAppendingPathComponent:@"outside-write"];
        NSData *bytes = [@"workspace-fixture" dataUsingEncoding:NSUTF8StringEncoding];
        if (![bytes writeToFile:outsideRead atomically:YES]) return 2;
        if (![[NSData dataWithContentsOfFile:outsideRead] isEqualToData:bytes]) return 2;
        if ([NSFileManager.defaultManager fileExistsAtPath:outsideWrite]) return 2;

        NSURL *hostBundle = [NSURL fileURLWithPath:[NSString stringWithUTF8String:argv[3]] isDirectory:YES];
        NSURL *service = [hostBundle URLByAppendingPathComponent:
            @"Contents/XPCServices/IsolationExecutor.xpc" isDirectory:YES];
        NSString *requirement = BundleRequirement(service);
        __block NSDictionary *observed = nil;
        __block NSNumber *xpcErrorCode = nil;
        NSXPCConnection *connection = [[NSXPCConnection alloc] initWithServiceName:ServiceName];
        dispatch_semaphore_t signal = dispatch_semaphore_create(0);
        if (requirement != nil) {
            [connection setCodeSigningRequirement:requirement];
            connection.remoteObjectInterface = [NSXPCInterface interfaceWithProtocol:@protocol(ProbeExecutor)];
            [connection resume];
            id<ProbeExecutor> proxy = [connection remoteObjectProxyWithErrorHandler:^(NSError *error) {
                xpcErrorCode = @(error.code);
                dispatch_semaphore_signal(signal);
            }];
            [proxy probeWithBytes:bytes outsideRead:outsideRead outsideWrite:outsideWrite reply:^(NSDictionary *result) {
                observed = result;
                dispatch_semaphore_signal(signal);
            }];
        }
        BOOL completed = requirement != nil && dispatch_semaphore_wait(signal, dispatch_time(DISPATCH_TIME_NOW,
            18 * NSEC_PER_SEC)) == 0;
        NSArray<NSString *> *expected = @[@"staged_authorized_read", @"outside_read_refusal", @"outside_write_refusal",
            @"staged_shell_and_child_refusal", @"tracked_child_cancelled", @"stage_cleanup"];
        NSMutableDictionary *cases = [NSMutableDictionary dictionary];
        cases[@"unrestricted_positive_control"] = @"pass";
        cases[@"bundled_xpc_peers"] = completed && xpcErrorCode == nil && observed != nil ? @"pass" : @"fail";
        for (NSString *name in expected) {
            NSNumber *value = observed[name];
            cases[name] = value == nil ? @"unavailable" : value.boolValue ? @"pass" : @"fail";
        }
        if ([NSFileManager.defaultManager fileExistsAtPath:outsideWrite]) cases[@"outside_write_refusal"] = @"fail";
        [connection invalidate];

        NSDictionary *report = @{ @"os": NSProcessInfo.processInfo.operatingSystemVersionString,
            @"cases": cases, @"scope": @"ad-hoc disposable standalone fixture",
            @"service_requirement_resolved": @(requirement != nil),
            @"xpc_error_code": xpcErrorCode ?: NSNull.null };
        NSData *json = [NSJSONSerialization dataWithJSONObject:report options:NSJSONWritingPrettyPrinted error:NULL];
        return [json writeToFile:receipt atomically:YES] ? 0 : 1;
    }
}
#endif
#endif
