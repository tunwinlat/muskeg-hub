#import <Foundation/Foundation.h>
#import <Security/Security.h>
#include <errno.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/socket.h>
#include <sys/un.h>

static NSString *const ServiceName = @"ca.pocotech.muskeg.isolationfixture.executor";

@protocol ProbeExecutor
- (void)probeWithBytes:(NSData *)bytes
           outsideRead:(NSString *)outsideRead
          outsideWrite:(NSString *)outsideWrite
                 reply:(void (^)(NSDictionary<NSString *, NSNumber *> *))reply;
- (void)openFixtureExecutorWithStream:(NSFileHandle *)stream
                                scope:(NSString *)scope
                          outsideRead:(NSString *)outsideRead
                                reply:(void (^)(NSString *, NSNumber *))reply;
- (void)waitForFixtureExit:(void (^)(NSNumber *))reply;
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
@property NSTask *vendor;
@property NSNumber *exitStatus;
@property (copy) void (^exitReply)(NSNumber *);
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
    NSXPCInterface *interface = [NSXPCInterface interfaceWithProtocol:@protocol(ProbeExecutor)];
    [interface setClasses:[NSSet setWithObject:NSFileHandle.class]
              forSelector:@selector(openFixtureExecutorWithStream:scope:outsideRead:reply:)
            argumentIndex:0 ofReply:NO];
    connection.exportedInterface = interface;
    connection.exportedObject = self;
    __weak Executor *owner = self;
    connection.invalidationHandler = ^{
        NSTask *child = owner.vendor;
        if (child.running) [child terminate];
    };
    [connection resume];
    return YES;
}

// The test fixture accepts one fixed invocation per sandboxed service. It never
// accepts caller-controlled executables, argument vectors, profiles or grants.
- (void)openFixtureExecutorWithStream:(NSFileHandle *)stream
                                scope:(NSString *)scope
                          outsideRead:(NSString *)outsideRead
                                reply:(void (^)(NSString *, NSNumber *))reply {
    if (self.vendor || [[NSUUID alloc] initWithUUIDString:scope] == nil ||
        !RefusesOpen(outsideRead, O_RDONLY)) {
        reply(@"", @0);
        return;
    }

    NSFileManager *files = NSFileManager.defaultManager;
    NSURL *stage = [NSURL fileURLWithPath:[NSTemporaryDirectory() stringByAppendingPathComponent:scope] isDirectory:YES];
    if (![files createDirectoryAtURL:stage withIntermediateDirectories:NO
                          attributes:@{NSFilePosixPermissions: @0700} error:NULL]) {
        reply(@"", @0);
        return;
    }
    NSData *canary = [@"authorized workspace fixture" dataUsingEncoding:NSUTF8StringEncoding];
    if (![canary writeToURL:[stage URLByAppendingPathComponent:@"probe.txt"] atomically:YES]) {
        [files removeItemAtURL:stage error:NULL];
        reply(@"", @0);
        return;
    }

    NSURL *binary = [NSBundle.mainBundle.bundleURL URLByAppendingPathComponent:@"Contents/MacOS/FixtureCodex"];
    NSTask *child = [[NSTask alloc] init];
    child.executableURL = binary;
    child.arguments = @[@"exec-server", @"--listen", @"stdio"];
    child.currentDirectoryURL = stage;
    child.environment = @{ @"PATH": @"/usr/bin:/bin", @"HOME": stage.path, @"CODEX_HOME": stage.path,
                           @"TMPDIR": stage.path, @"LANG": @"en_US.UTF-8" };
    child.standardInput = stream;
    child.standardOutput = stream;
    child.standardError = NSFileHandle.fileHandleWithNullDevice;
    __weak Executor *owner = self;
    child.terminationHandler = ^(NSTask *task) {
        [files removeItemAtURL:stage error:NULL];
        Executor *service = owner;
        @synchronized (service) {
            service.exitStatus = @(task.terminationStatus);
            if (service.exitReply) service.exitReply(service.exitStatus);
            service.exitReply = nil;
        }
    };
    if (![child launchAndReturnError:NULL]) {
        [files removeItemAtURL:stage error:NULL];
        reply(@"", @0);
        return;
    }
    self.vendor = child;
    reply(stage.URLByResolvingSymlinksInPath.path, @(child.processIdentifier));
}

- (void)waitForFixtureExit:(void (^)(NSNumber *))reply {
    @synchronized (self) {
        if (self.exitStatus) reply(self.exitStatus);
        else self.exitReply = reply;
    }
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
        if (argc != 3 && argc != 5) return 2;
        NSURL *client = [NSBundle.mainBundle.bundleURL URLByAppendingPathComponent:@"Contents/MacOS/IsolationClient"];
        NSTask *task = [[NSTask alloc] init];
        task.executableURL = client;
        NSMutableArray *arguments = [NSMutableArray array];
        for (int index = 1; index < argc; index++) [arguments addObject:[NSString stringWithUTF8String:argv[index]]];
        [arguments addObject:NSBundle.mainBundle.bundleURL.path];
        task.arguments = arguments;
        if (![task launchAndReturnError:NULL]) return 2;
        [task waitUntilExit];
        return task.terminationStatus;
    }
}
#else
static int BridgeExecutor(const char **argv) {
    NSString *socketPath = [NSString stringWithUTF8String:argv[1]];
    NSString *tokenPath = [NSString stringWithUTF8String:argv[2]];
    NSString *scope = [NSString stringWithUTF8String:argv[3]];
    NSString *outsideRead = [NSString stringWithUTF8String:argv[4]];
    NSString *bundle = [NSString stringWithUTF8String:argv[5]];
    NSString *token = [[NSString stringWithContentsOfFile:tokenPath encoding:NSUTF8StringEncoding error:NULL]
        stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if (token.length != 36 || strlen(socketPath.fileSystemRepresentation) >= sizeof(((struct sockaddr_un *)0)->sun_path)) return 2;
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return 2;
    struct sockaddr_un address = {0};
    address.sun_family = AF_UNIX;
    strlcpy(address.sun_path, socketPath.fileSystemRepresentation, sizeof(address.sun_path));
    if (connect(fd, (struct sockaddr *)&address, sizeof(address)) != 0) { close(fd); return 2; }
    uid_t peer;
    gid_t group;
    if (getpeereid(fd, &peer, &group) != 0 || peer != getuid()) { close(fd); return 2; }
    NSFileHandle *stream = [[NSFileHandle alloc] initWithFileDescriptor:fd closeOnDealloc:YES];

    NSURL *service = [[NSURL fileURLWithPath:bundle isDirectory:YES] URLByAppendingPathComponent:
        @"Contents/XPCServices/IsolationExecutor.xpc" isDirectory:YES];
    NSString *requirement = BundleRequirement(service);
    if (requirement == nil) return 2;
    NSXPCConnection *connection = [[NSXPCConnection alloc] initWithServiceName:ServiceName];
    [connection setCodeSigningRequirement:requirement];
    NSXPCInterface *interface = [NSXPCInterface interfaceWithProtocol:@protocol(ProbeExecutor)];
    [interface setClasses:[NSSet setWithObject:NSFileHandle.class]
              forSelector:@selector(openFixtureExecutorWithStream:scope:outsideRead:reply:)
            argumentIndex:0 ofReply:NO];
    connection.remoteObjectInterface = interface;
    dispatch_semaphore_t stopped = dispatch_semaphore_create(0);
    __block BOOL announced = NO;
    connection.invalidationHandler = ^{ dispatch_semaphore_signal(stopped); };
    [connection resume];
    id<ProbeExecutor> proxy = [connection remoteObjectProxyWithErrorHandler:^(NSError *error) {
        dispatch_semaphore_signal(stopped);
    }];
    [proxy openFixtureExecutorWithStream:stream scope:scope outsideRead:outsideRead reply:^(NSString *workspace, NSNumber *pid) {
        if (workspace.length == 0 || pid.intValue < 1) { dispatch_semaphore_signal(stopped); return; }
        NSData *message = [NSJSONSerialization dataWithJSONObject:
            @{@"proof": token, @"workspace": workspace, @"pid": pid} options:0 error:NULL];
        [stream writeData:message];
        [stream writeData:[@"\n" dataUsingEncoding:NSUTF8StringEncoding]];
        announced = YES;
        [proxy waitForFixtureExit:^(NSNumber *status) { dispatch_semaphore_signal(stopped); }];
    }];
    // The broker keeps this peer alive for the stdio channel. NSXPC invalidation
    // revokes the credential-free executor process owned by this service.
    dispatch_semaphore_wait(stopped, dispatch_time(DISPATCH_TIME_NOW, 120 * NSEC_PER_SEC));
    [connection invalidate];
    return announced ? 0 : 1;
}

int main(int argc, const char **argv) {
    @autoreleasepool {
        if (argc == 6) return BridgeExecutor(argv);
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
