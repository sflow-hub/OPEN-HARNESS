#import "PairedPhone.h"
#import <CommonCrypto/CommonDigest.h>
#import <Security/Security.h>

typedef struct OHPhone OHPhone;
extern OHPhone *oh_phone_new(const uint8_t *, const char *);
extern char *oh_phone_id(const OHPhone *);
extern char *oh_phone_call(const OHPhone *, const char *);
extern void oh_phone_string_free(char *);
extern void oh_phone_free(OHPhone *);

static NSDictionary *keyQuery(void) {
    return @{
        (__bridge id)kSecClass : (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService : @"org.openharness.tailnet.pair.v1",
        (__bridge id)kSecAttrAccount : @"desktop",
        (__bridge id)kSecAttrSynchronizable : @NO
    };
}
static NSString *takeString(char *p) {
    if (!p)
        return nil;
    NSString *result = [NSString stringWithUTF8String:p];
    oh_phone_string_free(p);
    return result;
}
static BOOL hexID(id key) {
    return [key isKindOfClass:NSString.class] && [key length] == 64 &&
           [key rangeOfCharacterFromSet:[NSCharacterSet characterSetWithCharactersInString:@"0123456789abcdef"]
                                            .invertedSet]
                   .location == NSNotFound;
}
static BOOL validOrigin(id raw) {
    if (![raw isKindOfClass:NSString.class]) return NO;
    NSURLComponents *parts = [NSURLComponents componentsWithString:raw];
    if (![parts.scheme isEqual:@"https"] || ![parts.host hasSuffix:@".ts.net"] || ![parts.port isEqual:@9443]) return NO;
    NSCharacterSet *hostChars = [NSCharacterSet characterSetWithCharactersInString:@"abcdefghijklmnopqrstuvwxyz0123456789.-"];
    return [parts.host rangeOfCharacterFromSet:hostChars.invertedSet].location == NSNotFound &&
        [raw isEqual:[NSString stringWithFormat:@"https://%@:9443", parts.host]];
}
@interface PairedPhone ()
@property(nonatomic, strong) dispatch_queue_t queue;
@property(nonatomic) OHPhone *handle; // Accessed only on queue.
@property(nonatomic, copy) NSDictionary *saved;
@property(nonatomic) NSUInteger epoch;
@property(nonatomic) OSStatus loadError;
@end
@implementation PairedPhone
- (instancetype)init {
    if ((self = [super init])) {
        _queue = dispatch_queue_create("org.openharness.phone", DISPATCH_QUEUE_SERIAL);
        [self loadIdentity];
    }
    return self;
}
- (void)dealloc {
    OHPhone *handle = _handle;
    if (handle) {
        dispatch_async(_queue, ^{ oh_phone_free(handle); });
    }
}
- (void)loadIdentity {
    NSMutableDictionary *query = [keyQuery() mutableCopy];
    query[(__bridge id)kSecReturnData] = @YES;
    CFTypeRef value = NULL;
    OSStatus code = SecItemCopyMatching((__bridge CFDictionaryRef)query, &value);
    self.loadError = code == errSecItemNotFound ? errSecSuccess : code;
    if (code == errSecSuccess) {
        NSData *data = CFBridgingRelease(value);
        NSDictionary *item = [NSPropertyListSerialization propertyListWithData:data
                                                                       options:0
                                                                        format:nil
                                                                         error:nil];
        if ([item isKindOfClass:NSDictionary.class] && validOrigin(item[@"desktop"]) &&
            [item[@"seed"] isKindOfClass:NSData.class] && [item[@"seed"] length] == 32)
            self.saved = item;
        else
            self.loadError = errSecDecode;
    }
}
- (BOOL)remembered {
    return self.saved != nil || self.loadError != errSecSuccess;
}
- (BOOL)save:(NSDictionary *)item {
    NSData *data = [NSPropertyListSerialization dataWithPropertyList:item
                                                              format:NSPropertyListBinaryFormat_v1_0
                                                             options:0
                                                               error:nil];
    if (!data)
        return NO;
    NSDictionary *attrs = @{
        (__bridge id)kSecValueData : data,
        (__bridge id)kSecAttrAccessible : (__bridge id)kSecAttrAccessibleWhenUnlockedThisDeviceOnly
    };
    NSDictionary *query = keyQuery();
    OSStatus code = SecItemUpdate((__bridge CFDictionaryRef)query, (__bridge CFDictionaryRef)attrs);
    if (code == errSecItemNotFound) {
        NSMutableDictionary *record = [query mutableCopy];
        [record addEntriesFromDictionary:attrs];
        code = SecItemAdd((__bridge CFDictionaryRef)record, NULL);
    }
    if (code != errSecSuccess)
        return NO;
    self.saved = [item copy];
    self.loadError = errSecSuccess;
    return YES;
}
- (void)forget:(OHReply)reply {
    OSStatus code = SecItemDelete((__bridge CFDictionaryRef)keyQuery());
    if (code != errSecSuccess && code != errSecItemNotFound) {
        reply(nil, @"Unlock the phone to forget this desktop.");
        return;
    }
    self.epoch++;
    self.saved = nil;
    self.loadError = errSecSuccess;
    dispatch_async(self.queue, ^{
      oh_phone_free(self.handle);
      self.handle = NULL;
    });
    reply(@{@"connected" : @NO, @"host" : @"", @"mode" : @"https"}, nil);
}
- (void)call:(NSDictionary *)req then:(void (^)(NSDictionary *, NSString *))done {
    NSData *bytes = [NSJSONSerialization dataWithJSONObject:req options:NSJSONWritingSortedKeys error:nil];
    if (!bytes || bytes.length > 128 * 1024) {
        done(@{@"ok" : @NO, @"error" : @"Request exceeds the phone limit.", @"status" : @400}, nil);
        return;
    }
    NSString *json = [[NSString alloc] initWithData:bytes encoding:NSUTF8StringEncoding];
    NSDictionary *identity = self.saved;
    NSUInteger epoch = self.epoch;
    dispatch_async(self.queue, ^{
      if (!self.handle)
          self.handle = oh_phone_new([identity[@"seed"] bytes], [identity[@"desktop"] UTF8String]);
      NSString *peer = takeString(oh_phone_id(self.handle));
      NSString *result = takeString(oh_phone_call(self.handle, json.UTF8String));
      NSDictionary *frame =
          result ? [NSJSONSerialization JSONObjectWithData:[result dataUsingEncoding:NSUTF8StringEncoding]
                                                   options:0
                                                     error:nil]
                 : nil;
      dispatch_async(dispatch_get_main_queue(), ^{
        if (epoch != self.epoch) {
            done(@{@"ok" : @NO, @"status" : @409, @"error" : @"Pairing changed."}, nil);
            return;
        }
        done([frame isKindOfClass:NSDictionary.class] ? frame : nil, peer);
      });
    });
}
- (void)pair:(NSString *)invitation reply:(OHReply)reply {
    if (self.remembered) {
        reply(nil, @"Forget the current desktop before pairing again.");
        return;
    }
    NSData *text = [invitation dataUsingEncoding:NSUTF8StringEncoding];
    id item = text.length && text.length <= 4096
                  ? [NSJSONSerialization JSONObjectWithData:text options:0 error:nil]
                  : nil;
    if (![item isKindOfClass:NSDictionary.class] || ![item[@"v"] isEqual:@2] || !validOrigin(item[@"desktop"]) ||
        ![item[@"invite"] isKindOfClass:NSString.class] || ![item[@"invite"] length] ||
        [item[@"invite"] length] > 128) {
        reply(nil, @"Use the pairing code from Remote Access in Open Harness.");
        return;
    }
    NSMutableData *seed = [NSMutableData dataWithLength:32];
    if (SecRandomCopyBytes(kSecRandomDefault, seed.length, seed.mutableBytes) != errSecSuccess ||
        ![self save:@{@"desktop" : item[@"desktop"], @"seed" : seed, @"invite" : item[@"invite"]}]) {
        reply(nil, @"Could not save the pairing identity. Unlock the phone and retry.");
        return;
    }
    self.epoch++;
    [self session:reply];
}
- (void)session:(OHReply)reply {
    if (self.loadError != errSecSuccess)
        [self loadIdentity];
    if (!self.saved) {
        reply(@{@"connected": @NO, @"mode": @"paired", @"state": self.loadError == errSecDecode ? @"unreadable" : @"locked"}, nil);
        return;
    }
    NSString *invite = self.saved[@"invite"];
    NSDictionary *req =
        invite ? @{@"action" : @"pair", @"invite" : invite, @"name" : @"iPhone"} : @{@"action" : @"session"};
    NSUInteger epoch = self.epoch;
    [self call:req
          then:^(NSDictionary *frame, NSString *fingerprint) {
            if (epoch != self.epoch) {
                reply(nil, @"Pairing changed.");
                return;
            }
            NSDictionary *v = [frame[@"value"] isKindOfClass:NSDictionary.class] ? frame[@"value"] : nil;
            NSString *state = [v[@"state"] isKindOfClass:NSString.class] ? v[@"state"] : @"offline";
            if (invite && frame && (v || [frame[@"status"] integerValue] == 409)) {
                NSMutableDictionary *updated = [self.saved mutableCopy];
                [updated removeObjectForKey:@"invite"];
                if (![self save:updated]) {
                    reply(nil, @"Unlock the phone to finish pairing.");
                    return;
                }
                if (!v) {
                    [self session:reply];
                    return;
                }
            } else if (invite && [frame[@"status"] integerValue] == 429) {
                state = @"capacity";
            } else if (frame && !v && [frame[@"status"] integerValue] < 500) {
                state = invite ? @"expired" : @"unavailable";
            }
            NSMutableArray *groups = [NSMutableArray array];
            if (hexID(fingerprint))
                for (NSUInteger i = 0; i < 64; i += 8)
                    [groups addObject:[fingerprint substringWithRange:NSMakeRange(i, 8)]];
            reply(
                @{
                    @"mode" : @"paired",
                    @"state" : state,
                    @"connected" : @([state isEqual:@"paired"] && [v[@"connected"] isEqual:@YES]),
                    @"host" : self.saved[@"desktop"],
                    @"fingerprint" : [groups componentsJoinedByString:@" "]
                },
                nil);
          }];
}
- (void)perform:(NSDictionary *)message reply:(OHReply)reply {
    NSString *action = message[@"action"];
    if ([action isEqual:@"received"] && self.saved) {
        NSString *requestId = message[@"requestId"];
        if (![requestId isKindOfClass:NSString.class] || ![[NSUUID alloc] initWithUUIDString:requestId]) {
            reply(nil, @"Invalid receipt.");
            return;
        }
        NSMutableDictionary *receipts = [self.saved[@"receipts"] mutableCopy];
        NSArray *keys = [receipts allKeysForObject:requestId];
        if (keys.count) {
            [receipts removeObjectsForKeys:keys];
            NSMutableDictionary *updated = [self.saved mutableCopy];
            updated[@"receipts"] = receipts;
            if (![self save:updated]) {
                reply(nil, @"Unlock the phone to acknowledge delivery.");
                return;
            }
        }
        reply(@{@"ok" : @YES}, nil);
        return;
    }
    NSDictionary *fields = @{
        @"agents" : @[],
        @"runs" : @[],
        @"machines" : @[],
        @"events" : @[ @"id", @"after" ],
        @"create" : @[ @"agentId", @"prompt", @"replyToRunId" ],
        @"steer" : @[ @"id", @"text" ],
        @"approval" : @[ @"id", @"approvalId", @"decision" ]
    };
    if (![action isKindOfClass:NSString.class] || !fields[action] || !self.saved) {
        reply(nil, @"Unsupported phone action.");
        return;
    }
    NSMutableDictionary *req = [@{@"action" : action} mutableCopy];
    for (NSString *key in fields[action])
        if (message[key])
            req[key] = message[key];
    NSString *digest = nil;
    if ([@[ @"create", @"steer", @"approval" ] containsObject:action]) {
        NSData *data = [NSJSONSerialization dataWithJSONObject:req options:NSJSONWritingSortedKeys error:nil];
        if (!data || data.length > 120 * 1024) {
            reply(nil, @"Task exceeds the phone limit.");
            return;
        }
        unsigned char hash[CC_SHA256_DIGEST_LENGTH];
        CC_SHA256(data.bytes, (CC_LONG)data.length, hash);
        digest = [[NSData dataWithBytes:hash length:sizeof(hash)] base64EncodedStringWithOptions:0];
        NSMutableDictionary *receipts =
            [self.saved[@"receipts"] mutableCopy] ?: [NSMutableDictionary dictionary];
        if (!receipts[digest]) {
            if (receipts.count >= 128) {
                reply(nil, @"128 requests have unconfirmed delivery. Retry a previous request with the same contents, or check Activity before forgetting this desktop.");
                return;
            }
            receipts[digest] = NSUUID.UUID.UUIDString;
            NSMutableDictionary *updated = [self.saved mutableCopy];
            updated[@"receipts"] = receipts;
            if (![self save:updated]) {
                reply(nil, @"Unlock the phone to save the request before sending.");
                return;
            }
        }
        req[@"requestId"] = receipts[digest];
    }
    NSUInteger epoch = self.epoch;
    [self call:req
          then:^(NSDictionary *frame, NSString *fingerprint) {
            if (epoch != self.epoch) {
                reply(nil, @"Pairing changed.");
                return;
            }
            if (!frame) {
                reply(nil, digest ? @"Delivery is unconfirmed. Retry the same request to check its receipt."
                                  : @"The desktop is offline or unreachable.");
                return;
            }
            if (digest && ![frame[@"ok"] isEqual:@YES] && [frame[@"status"] integerValue] >= 400 &&
                [frame[@"status"] integerValue] < 500) {
                NSMutableDictionary *receipts = [self.saved[@"receipts"] mutableCopy],
                                    *updated = [self.saved mutableCopy];
                if ([receipts[digest] isEqual:req[@"requestId"]])
                    [receipts removeObjectForKey:digest];
                updated[@"receipts"] = receipts;
                if (![self save:updated]) {
                    reply(nil, @"Unlock the phone and retry the same request to confirm delivery.");
                    return;
                }
            }
            if (![frame[@"ok"] isEqual:@YES] || ![frame[@"value"] isKindOfClass:NSDictionary.class]) {
                reply(nil, [frame[@"error"] isKindOfClass:NSString.class]
                               ? frame[@"error"]
                               : @"The coordinator could not complete this request.");
                return;
            }
            if (digest) {
                NSMutableDictionary *value = [frame[@"value"] mutableCopy];
                value[@"deliveryReceipt"] = req[@"requestId"];
                reply(value, nil);
            } else {
                reply(frame[@"value"], nil);
            }
          }];
}
@end
