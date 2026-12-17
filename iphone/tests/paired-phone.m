#import "PairedPhone.h"
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#include <stdatomic.h>
static NSMutableDictionary *store;
static NSMutableArray *requests;
static NSString *desktop, *invite;
static NSString *state = @"unknown";
static BOOL ambiguous = NO, reject = NO, keyLocked = NO;
static int checks;
static BOOL capacity = NO, relay = NO, testingCellular = NO, noPath = NO;
static NSString *relayURL=@"https://usw1-1.relay.n0.iroh-canary.iroh.link./";
static void check(BOOL ok, NSString *where) {
    checks++;
    if (!ok) {
        fprintf(stderr, "FAIL %s\n", where.UTF8String);
        exit(1);
    }
}
OSStatus QAItemCopyMatching(CFDictionaryRef q, CFTypeRef *value) {
    if (keyLocked)
        return errSecInteractionNotAllowed;
    if (!store)
        return errSecItemNotFound;
    *value = CFBridgingRetain(store[(__bridge id)kSecValueData]);
    return errSecSuccess;
}
OSStatus QAItemUpdate(CFDictionaryRef query, CFDictionaryRef update) {
    if (keyLocked)
        return errSecInteractionNotAllowed;
    if (!store)
        return errSecItemNotFound;
    [store addEntriesFromDictionary:(__bridge NSDictionary *)update];
    return errSecSuccess;
}
OSStatus QAItemAdd(CFDictionaryRef record, CFTypeRef *value) {
    if (keyLocked)
        return errSecInteractionNotAllowed;
    if (store)
        return errSecDuplicateItem;
    store = [(__bridge NSDictionary *)record mutableCopy];
    check([store[(__bridge id)kSecAttrAccessible]
              isEqual:(__bridge id)kSecAttrAccessibleWhenUnlockedThisDeviceOnly],
          @"device-only, protected Keychain storage");
    check([store[(__bridge id)kSecAttrSynchronizable] isEqual:@NO], @"identity stays on this phone");
    return errSecSuccess;
}
OSStatus QAItemDelete(CFDictionaryRef query) {
    if (keyLocked)
        return errSecInteractionNotAllowed;
    store = nil;
    return errSecSuccess;
}
OSStatus QARandomCopy(SecRandomRef random, size_t count, void *bytes) {
    memset(bytes, 0x42, count);
    return errSecSuccess;
}
typedef struct OHPhone {
    int x;
} OHPhone;
static OHPhone fixture;
OHPhone *oh_phone_new(const uint8_t *seed, const char *target, BOOL cellular) {
    check(seed && seed[0] == 0x42 && [desktop isEqual:[NSString stringWithUTF8String:target]],
          @"stored seed and intended desktop used");
    testingCellular=cellular;
    return noPath ? NULL : &fixture;
}
NSString *oh_phone_fingerprint(const uint8_t *seed) {
    return seed && seed[0]==0x42 ? @"b00b1000b00b1000b00b1000b00b1000b00b1000b00b1000b00b1000b00b1000" : nil;
}
char *oh_phone_call(const OHPhone *phone, const char *s) {
    if (!phone) return NULL;
    NSData *packet = [[NSString stringWithUTF8String:s] dataUsingEncoding:NSUTF8StringEncoding];
    NSDictionary *req = [NSJSONSerialization JSONObjectWithData:packet options:0 error:NULL];
    @synchronized(requests) {
        [requests addObject:req];
    }
    if (capacity) return strdup("{\"ok\":false,\"status\":429}");
    if (ambiguous)
        return NULL;
    NSString *a = req[@"action"];
    NSDictionary *v;
    if ([a isEqual:@"nearbyPair"]) {
        state=@"pending";
        return strdup("{\"ok\":true,\"value\":{\"state\":\"pending\"},\"comparison\":\"0001 2345\"}");
    }
    if ([a isEqual:@"pair"]) {
        check([req[@"invite"] isEqual:invite], @"same single-use invitation");
        state = @"pending";
    }
    if ([a isEqual:@"session"] || [a isEqual:@"pair"])
        v = @{@"state" : state, @"connected" : @([state isEqual:@"paired"]),
              @"away":@(relay),@"relay":relay?relayURL:NSNull.null,
              @"approvals": [desktop hasPrefix:@"nearby|"] ? @NO : @YES};
    else
        v = @{@"id" : @"run-fixture", @"pending" : @YES, @"ok" : @YES};
    NSDictionary *frame = reject
                              ? @{@"ok" : @NO,
                                  @"status" : @409,
                                  @"error" : @"Scoped fixture conflict."}
                              : @{@"ok" : @YES,
                                  @"value" : v, @"route":testingCellular?@"cellular":@"direct"};
    NSData *response = [NSJSONSerialization dataWithJSONObject:frame options:0 error:NULL];
    return strdup([[[NSString alloc] initWithData:response encoding:NSUTF8StringEncoding] UTF8String]);
}
void oh_phone_string_free(char *p) { free(p); }
void oh_phone_free(OHPhone *p) {}
static id invoke(void (^body)(OHReply), NSString *wantedError) {
    __block BOOL done = NO;
    __block id value;
    __block NSString *error;
    body(^(id v, NSString *e) {
      value = v;
      error = e;
      done = YES;
    });
    NSDate *until = [NSDate dateWithTimeIntervalSinceNow:3];
    while (!done && until.timeIntervalSinceNow > 0)
        [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:.001]];
    check(done, @"callback");
    check(wantedError ? ([error localizedCaseInsensitiveContainsString:wantedError] && value == nil)
                      : (!error && value != nil),
          [NSString stringWithFormat:@"reply %@, got %@", wantedError, error]);
    return value;
}
static id call(PairedPhone *p, NSDictionary *message, NSString *error) {
    return invoke(
        ^(OHReply reply) {
          [p perform:message reply:reply];
        },
        error);
}
static id session(PairedPhone *p) {
    return invoke(
        ^(OHReply reply) {
          [p session:reply];
        },
        nil);
}
static NSString *uuid(void) { return requests.lastObject[@"requestId"]; }
static NSDictionary *saved(void) {
    return [NSPropertyListSerialization propertyListWithData:store[(__bridge id)kSecValueData]
                                                     options:0
                                                      format:NULL
                                                       error:NULL];
}
int main(void) {
    @autoreleasepool {
        NSFileManager *files=NSFileManager.defaultManager;
        NSURL *support=[files URLsForDirectory:NSApplicationSupportDirectory inDomains:NSUserDomainMask].firstObject;
        NSString *home=[NSProcessInfo.processInfo.environment[@"CFFIXED_USER_HOME"] stringByStandardizingPath];
        check(home.length && [support.path hasPrefix:[home stringByAppendingString:@"/"]],@"isolated recovery directory");
        NSURL *file=[support URLByAppendingPathComponent:@"OpenHarnessDraft/pending"];
        requests = [NSMutableArray array];
        desktop = @"https://mac.example.ts.net:9443";
        invite = @"fixture-invitation-with-high-entropy";
        NSDictionary *input = @{@"v" : @2, @"desktop" : desktop, @"invite" : invite, @"name" : @"Desk"};
        NSString *qr = [[NSString alloc] initWithData:[NSJSONSerialization dataWithJSONObject:input
                                                                                      options:0
                                                                                        error:NULL]
                                             encoding:NSUTF8StringEncoding];
        PairedPhone *p = [PairedPhone new];
        for (NSString *bad in @[ @"", @"invalid JSON", @"{\"v\":1,\"desktop\":\"wrong\",\"invite\":\"a\"}" ]) {
            invoke(
                ^(OHReply reply) {
                  [p pair:bad reply:reply];
                },
                @"pairing code");
        }
        check(!p.remembered && requests.count == 0, @"bad scans never send");
        ambiguous = YES;
        id status = invoke(
            ^(OHReply reply) {
              [p pair:qr reply:reply];
            },
            nil);
        check([status[@"state"] isEqual:@"offline"] && ![status[@"connected"] boolValue],
              @"offline initial claim is retryable");
        check([saved()[@"invite"] isEqual:invite], @"invite retained while delivery is uncertain");
        ambiguous = NO;
        capacity = YES;
        status = session(p);
        check([status[@"state"] isEqual:@"capacity"] && [saved()[@"invite"] isEqual:invite], @"full desktop retains invitation");
        capacity = NO;
        status = session(p);
        check([status[@"state"] isEqual:@"pending"] && ![status[@"connected"] boolValue], @"pending gate");
        check(!saved()[@"invite"], @"consumed invite removed");
        check([status[@"fingerprint"] length] == 71 && !status[@"seed"] && !status[@"invite"] &&
                  !status[@"desktop"],
              @"only comparison fingerprint goes to the web view");
        state = @"paired";
        p = [PairedPhone new];
        check(p.remembered, @"grant restored");
        status = session(p);
        check([status[@"state"] isEqual:@"paired"] && [status[@"connected"] boolValue], @"paired cold restore");
        keyLocked = YES;
        PairedPhone *locked = [PairedPhone new];
        check(locked.remembered, @"locked identity treated as existing");
        check([session(locked)[@"state"] isEqual:@"locked"], @"locked grant stays in the recoverable pairing screen");
        keyLocked = NO;
        check([session(locked)[@"state"] isEqual:@"paired"], @"unlock reload");
        for (NSDictionary *m in @[
                 @{@"action" : @"create", @"agentId" : @"agent", @"prompt" : @"Queue once"},
                 @{@"action" : @"steer", @"id" : @"run", @"text" : @"Follow up"},
                 @{@"action" : @"approval", @"id" : @"run", @"approvalId" : @"a1", @"decision" : @"once"}
             ]) {
            NSMutableDictionary *extra = [m mutableCopy];
            extra[@"requestId"] = @"not-a-uuid";
            extra[@"privateField"] = @"ignored";
            ambiguous = YES;
            call(p, extra, @"unconfirmed");
            NSString *original = uuid();
            check([[NSUUID alloc] initWithUUIDString:original] != nil, @"native idempotency UUID");
            check(!requests.lastObject[@"privateField"] && ![original isEqual:extra[@"requestId"]],
                  @"wire fields allowlisted; native UUID wins");
            p = [PairedPhone new];
            ambiguous = NO;
            id delivered = call(p, m, nil);
            check([uuid() isEqual:original] && [delivered[@"deliveryReceipt"] isEqual:original],
                  @"same UUID after process restart/lost reply");
            p = [PairedPhone
                new]; // iOS gave native the result and terminated WebKit before its acknowledgement.
            delivered = call(p, m, nil);
            check([uuid() isEqual:original] && [delivered[@"deliveryReceipt"] isEqual:original],
                  @"pending UUID survives lost successful WebKit delivery");
            NSUInteger beforeAck = requests.count;
            call(p, @{@"action" : @"received", @"requestId" : original}, nil);
            check(beforeAck == requests.count, @"delivery acknowledgement never goes to desktop");
            call(p, m, nil);
            check(![uuid() isEqual:original],
                  @"new intentional submission after acknowledgement has fresh UUID");
        }
        keyLocked = YES;
        NSUInteger count = requests.count;
        call(p, @{@"action" : @"create", @"agentId" : @"agent", @"prompt" : @"Blocked until key saved"},
             @"unlock");
        check(requests.count == count, @"never send if journal persistence failed");
        keyLocked = NO;
        invoke(
            ^(OHReply reply) {
              [p forget:reply];
            },
            nil);
        check(!p.remembered && !store && ![PairedPhone new].remembered,
              @"Forget clears restored device grant and outstanding UUIDs");
        desktop=@"nearby|b00b1000b00b1000b00b1000b00b1000b00b1000b00b1000b00b1000b00b1000|192.168.2.3:3100";
        NSDictionary *device=@{@"desktop":desktop,@"name":@"Test Mac"};
        status=invoke(^(OHReply reply){[p nearby:device reply:reply];},nil);
        check([status[@"comparison"] isEqual:@"0001 2345"] && ![status[@"connected"] boolValue],@"comparison stays local");
        call(p,@{@"action":@"cancelPairing"},nil);
        check(!store && !p.remembered,@"cancel clears unconfirmed identity");
        invoke(^(OHReply reply){[p nearby:device reply:reply];},nil);
        state=@"paired";
        status=session(p);
        check([status[@"nearby"] boolValue] && status[@"approvals"]==(__bridge id)kCFBooleanFalse, @"chat-only boolean survives WebKit bridge");
        check(!saved()[@"comparison"] && !status[@"seed"],@"number removed and key protected");
        NSDictionary *draft=@{@"key":@"new-assistant",@"text":@"Private text"};
        NSDictionary *finalDraft=@{@"key":@"new-assistant",@"text":@"Last keystroke"};
        call(p,@{@"action":@"draft",@"value":draft},nil);
        NSMutableDictionary *legacy=[saved() mutableCopy];
        [legacy removeObjectForKey:@"draftKey"];
        store[(__bridge id)kSecValueData]=[NSPropertyListSerialization dataWithPropertyList:legacy
            format:NSPropertyListBinaryFormat_v1_0 options:0 error:nil];
        p=[PairedPhone new];
        status=session(p);
        check([status[@"draft"] isEqual:draft] && saved()[@"draftKey"] && !status[@"draftKey"],
              @"upgrading a pairing preserves the draft and keeps the recovery key private");
        keyLocked=YES;
        call(p,@{@"action":@"draft",@"value":@{@"key":@"new-assistant",@"text":@"First edit"}},nil);
        call(p,@{@"action":@"draft",@"value":finalDraft},nil);
        check([saved()[@"draft"] isEqual:draft],@"locked storage keeps the last durable draft");
        NSData *sealed=[NSData dataWithContentsOfURL:file];
        NSNumber *excluded=nil;
        [file.URLByDeletingLastPathComponent getResourceValue:&excluded forKey:NSURLIsExcludedFromBackupKey error:nil];
        check(sealed.length && excluded.boolValue,@"pending file is in the backup-excluded directory");
        for (NSData *private in @[[finalDraft[@"text"] dataUsingEncoding:NSUTF8StringEncoding],saved()[@"seed"],saved()[@"draftKey"]])
            check([sealed rangeOfData:private options:0 range:NSMakeRange(0,sealed.length)].location==NSNotFound,
                  @"recovery file does not expose text or keys");
        NSUInteger sent=requests.count;
        call(p,@{@"action":@"create",@"agentId":@"assistant",@"prompt":finalDraft[@"text"]},@"unlock");
        check(requests.count==sent && [[NSData dataWithContentsOfURL:file] isEqual:sealed],
              @"pending recovery cannot authorize a new send or replace a durable request ID");
        p=[PairedPhone new];
        status=session(p);
        check([status[@"state"] isEqual:@"locked"] && !status[@"draft"],@"no draft exposure during a locked cold start");
        keyLocked=NO;
        check([session(p)[@"draft"] isEqual:finalDraft],@"a cold start after lock restores the last keystroke");
        check([saved()[@"draft"] isEqual:finalDraft],@"resuming saves the last keystroke after unlock");
        check(![files fileExistsAtPath:file.path],@"successful recovery removes the pending file");
        id result=call(p,@{@"action":@"create",@"agentId":@"assistant",@"prompt":finalDraft[@"text"]},nil);
        keyLocked=YES;
        call(p,@{@"action":@"draft",@"value":@{}},nil);
        call(p,@{@"action":@"received",@"requestId":result[@"deliveryReceipt"]},nil);
        check([saved()[@"receipts"] count]==1 && [saved()[@"draft"] isEqual:finalDraft],@"locked acknowledgement retains the durable retry ID");
        NSUInteger beforeUnlock=requests.count;
        p=[PairedPhone new];
        keyLocked=NO;
        session(p);
        check(!saved()[@"draft"] && ![saved()[@"receipts"] count] && requests.count==beforeUnlock+1,
              @"unlock clears the confirmed draft and receipt locally without another send");
        check([sealed writeToURL:file atomically:YES],@"recreate a leftover file after interrupted cleanup");
        p=[PairedPhone new];
        check(![session(p)[@"draft"] count],@"a stale recovery file cannot resurrect a delivered message");
        keyLocked=YES;
        call(p,@{@"action":@"draft",@"value":finalDraft},nil);
        NSMutableData *damaged=[[NSData dataWithContentsOfURL:file] mutableCopy];
        check(damaged.length>0,@"second locked draft was written");
        ((uint8_t *)damaged.mutableBytes)[damaged.length-1]^=1;
        check([damaged writeToURL:file atomically:YES],@"simulate a damaged recovery file");
        keyLocked=NO;
        p=[PairedPhone new];
        check(![session(p)[@"draft"] count],@"a damaged file cannot replace the Keychain draft");
        NSUInteger before=requests.count;
        call(p,@{@"action":@"draft",@"value":draft},nil);
        check(requests.count==before,@"draft never sent to Mac");
        p=[PairedPhone new];
        check([session(p)[@"draft"] isEqual:draft],@"cold reopen restores draft");
        NSDictionary *startTest=@{@"action":@"cellularTest",@"enabled":@YES};
        call(p,startTest,@"unsupported");
        relay=YES;
        status=session(p);
        check([status[@"relayAvailable"] boolValue] && ![status[@"useRelay"] boolValue],@"Mac cannot opt in phone");
        call(p,startTest,@"unsupported");
        call(p,@{@"action":@"relay",@"enabled":@YES},nil);
        NSString *local=desktop;
        desktop=[desktop stringByAppendingFormat:@"|%@",relayURL];
        check([session(p)[@"useRelay"] boolValue] && !testingCellular,@"automatic relay enabled");
        NSDictionary *replyMessage=@{@"action":@"create", @"agentId":@"agent", @"prompt":@"Continue", @"replyToRunId":@"original"};
        for (NSNumber *cellular in @[@YES,@NO]) {
            ambiguous=YES;
            call(p,replyMessage,@"unconfirmed");
            NSDictionary *attempt=requests.lastObject;
            ambiguous=NO;
            call(p,@{@"action":@"cellularTest",@"enabled":cellular},nil);
            check([session(p)[@"connected"] boolValue] && testingCellular==cellular.boolValue,@"switched transport after lost response");
            NSDictionary *accepted=call(p,replyMessage,nil);
            check([requests.lastObject isEqual:attempt] && [accepted[@"deliveryReceipt"] isEqual:attempt[@"requestId"]],
                  @"a retry across transports preserves the entire request and receipt");
            call(p,@{@"action":@"received",@"requestId":accepted[@"deliveryReceipt"]},nil);
            check(![saved()[@"receipts"] count],@"confirmed reply cleared its receipt");
        }
        reject=YES;
        check([call(p,replyMessage,nil)[@"rejected"] isEqual:@"Scoped fixture conflict."] && ![saved()[@"receipts"] count],
              @"a rejected reply can be edited and sent to a newer turn");
        reject=NO;
        call(p,startTest,nil);
        status=session(p);
        check([status[@"cellularTest"] boolValue] && [status[@"route"] isEqual:@"cellular"],@"test uses separate transport");
        check(!saved()[@"cellularTest"] && [status[@"draft"] isEqual:draft],@"temporary cellular selection keeps draft");
        p=[PairedPhone new];
        status=session(p);
        check(![status[@"cellularTest"] boolValue] && [status[@"useRelay"] boolValue] && !testingCellular,@"cold reopen uses automatic routing");
        NSString *fingerprint=status[@"fingerprint"];
        call(p,startTest,nil);
        ambiguous=YES;
        status=session(p);
        check([status[@"state"] isEqual:@"offline"] && [status[@"cellularTest"] boolValue] && ![status[@"route"] length],@"unverified test stays offline");
        noPath=YES;
        for (int i=0;i<3;i++) {
            status=session(p);
            check([status[@"state"] isEqual:@"offline"] && [status[@"fingerprint"] isEqual:fingerprint] && fingerprint.length==71,
                  @"an unavailable transport keeps the same pairing fingerprint through repeated offline polls");
            check(![status[@"connected"] boolValue] && ![status[@"draft"] count] && ![status[@"route"] length],
                  @"an offline identity is not an authenticated session");
        }
        noPath=NO;
        call(p,@{@"action":@"cellularTest",@"enabled":@NO},nil);
        ambiguous=NO;
        status=session(p);
        check([status[@"connected"] boolValue] && !testingCellular && [status[@"fingerprint"] isEqual:fingerprint] &&
              [status[@"draft"] isEqual:draft],@"reconnect restores the same pairing and draft");
        relay=NO;
        status=session(p);
        check(![status[@"useRelay"] boolValue] && !saved()[@"relay"],@"Mac disabling remote access clears relay");
        desktop=local;
        state=@"revoked";
        status=session(p);
        check([status[@"state"] isEqual:@"revoked"] && !status[@"draft"] && !p.remembered && !store,@"revocation clears identity and drafts");
        check(![files fileExistsAtPath:file.path],@"revocation removes any remaining recovery data");
        printf("PASS %d checks of real Objective-C paired client, including Keychain persistence, protected "
               "storage, cold reopen, ambiguous create/steer/approval replay, and forget. Keychain/C wire were "
               "fixtures.\n",
               checks);
    }
    return 0;
}
