#import "PairedPhone.h"
#import "NearbyBrowser.h"
#import <CommonCrypto/CommonDigest.h>
#import <Security/Security.h>

typedef struct OHPhone OHPhone;
extern OHPhone *oh_phone_new(const uint8_t *, const char *, BOOL);
extern NSString *oh_phone_fingerprint(const uint8_t *);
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
// A locked phone can create a new Class B file. Only the matching unlocked
// Keychain record can open it, even if an old file survives a crash or re-pair.
static NSURL *pendingDraftURL(void) {
    NSURL *base = [NSFileManager.defaultManager URLsForDirectory:NSApplicationSupportDirectory
                                                      inDomains:NSUserDomainMask].firstObject;
    return [[base URLByAppendingPathComponent:@"OpenHarnessDraft" isDirectory:YES] URLByAppendingPathComponent:@"pending"];
}
static NSData *newDraftKey(void) {
    NSDictionary *attributes = @{(__bridge id)kSecAttrKeyType:(__bridge id)kSecAttrKeyTypeECSECPrimeRandom,
                                 (__bridge id)kSecAttrKeySizeInBits:@256};
    SecKeyRef key = SecKeyCreateRandomKey((__bridge CFDictionaryRef)attributes, NULL);
    if (!key) return nil;
    NSData *data = CFBridgingRelease(SecKeyCopyExternalRepresentation(key, NULL));
    CFRelease(key);
    return data;
}
static NSData *draftData(NSData *key, NSData *input, BOOL encrypt) {
    if (![key isKindOfClass:NSData.class] || !input.length) return nil;
    NSDictionary *attributes = @{(__bridge id)kSecAttrKeyType:(__bridge id)kSecAttrKeyTypeECSECPrimeRandom,
                                 (__bridge id)kSecAttrKeyClass:(__bridge id)kSecAttrKeyClassPrivate};
    SecKeyRef privateKey = SecKeyCreateWithData((__bridge CFDataRef)key, (__bridge CFDictionaryRef)attributes, NULL);
    if (!privateKey) return nil;
    SecKeyAlgorithm algorithm = kSecKeyAlgorithmECIESEncryptionStandardVariableIVX963SHA256AESGCM;
    CFDataRef result = NULL;
    if (encrypt) {
        SecKeyRef publicKey = SecKeyCopyPublicKey(privateKey);
        if (publicKey) {
            result = SecKeyCreateEncryptedData(publicKey, algorithm, (__bridge CFDataRef)input, NULL);
            CFRelease(publicKey);
        }
    } else {
        result = SecKeyCreateDecryptedData(privateKey, algorithm, (__bridge CFDataRef)input, NULL);
    }
    CFRelease(privateKey);
    return CFBridgingRelease(result);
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
@property(nonatomic) BOOL localSavePending;
@property(nonatomic) NSUInteger epoch;
@property(nonatomic) OSStatus loadError;
@property(nonatomic,strong) NearbyBrowser *rediscovery;
@property(nonatomic) BOOL authenticated;
@property(nonatomic) NSTimeInterval cellularUntil;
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
        if ([item isKindOfClass:NSDictionary.class] && (validOrigin(item[@"desktop"]) ||
            ([item[@"desktop"] isKindOfClass:NSString.class] && [item[@"desktop"] hasPrefix:@"nearby|"] &&
            [item[@"desktop"] componentsSeparatedByString:@"|"].count==3 && hexID([item[@"desktop"] componentsSeparatedByString:@"|"][1]))) &&
            [item[@"seed"] isKindOfClass:NSData.class] && [item[@"seed"] length] == 32)
        {
            self.saved = item;
            if (!item[@"draftKey"]) [self save:item]; // Upgrade the existing pairing while unlocked.
            else [self recoverDraft];
        } else
            self.loadError = errSecDecode;
    }
}
- (BOOL)writePendingDraft {
    // An acknowledgement can only remove existing receipts. No pairing secret,
    // outbound request or new retry ID belongs in the recovery file.
    NSDictionary *pending = @{@"draft":self.saved[@"draft"] ?: @{},
                              @"remaining":[self.saved[@"receipts"] allValues] ?: @[]};
    NSData *data = [NSPropertyListSerialization dataWithPropertyList:pending format:NSPropertyListBinaryFormat_v1_0
                                                            options:0 error:nil];
    NSData *sealed = draftData(self.saved[@"draftKey"], data, YES);
    NSURL *url = pendingDraftURL(), *directory = url.URLByDeletingLastPathComponent;
    if (!sealed || !directory ||
        ![NSFileManager.defaultManager createDirectoryAtURL:directory withIntermediateDirectories:YES attributes:nil error:nil] ||
        ![directory setResourceValue:@YES forKey:NSURLIsExcludedFromBackupKey error:nil]) return NO;
    return [sealed writeToURL:url options:NSDataWritingAtomic | NSDataWritingFileProtectionCompleteUnlessOpen error:nil];
}
- (void)recoverDraft {
    NSURL *url = pendingDraftURL();
    NSError *error = nil;
    NSData *sealed = [NSData dataWithContentsOfURL:url options:0 error:&error];
    if (!sealed) {
        if (![error.domain isEqual:NSCocoaErrorDomain] || error.code != NSFileReadNoSuchFileError) {
            // Protected files can still be unavailable during the unlock transition.
            self.saved = nil;
            self.loadError = errSecInteractionNotAllowed;
        }
        return;
    }
    NSData *data = draftData(self.saved[@"draftKey"], sealed, NO);
    NSDictionary *pending = data ? [NSPropertyListSerialization propertyListWithData:data options:0 format:NULL error:nil] : nil;
    if (![pending isKindOfClass:NSDictionary.class] || ![pending[@"draft"] isKindOfClass:NSDictionary.class] ||
        ![pending[@"remaining"] isKindOfClass:NSArray.class]) return;
    NSMutableDictionary *item = [self.saved mutableCopy];
    if ([pending[@"draft"] count]) item[@"draft"] = pending[@"draft"];
    else [item removeObjectForKey:@"draft"];
    NSMutableDictionary *receipts = [item[@"receipts"] mutableCopy];
    for (NSString *digest in receipts.allKeys)
        if (![pending[@"remaining"] containsObject:receipts[digest]]) [receipts removeObjectForKey:digest];
    if (receipts) item[@"receipts"] = receipts;
    self.saved = item;
    self.localSavePending = YES;
}
- (BOOL)remembered {
    return self.saved != nil || self.loadError != errSecSuccess;
}
- (BOOL)save:(NSDictionary *)item {
    return [self save:item deferWhenLocked:NO];
}
- (BOOL)save:(NSDictionary *)item deferWhenLocked:(BOOL)defer {
    NSMutableDictionary *next = [item mutableCopy];
    // Rotate in the same commit as the recovered draft so an interrupted
    // cleanup cannot resurrect old text or clear a later delivery receipt.
    if (!item[@"draftKey"] || self.localSavePending) {
        next[@"draftKey"] = newDraftKey();
        if (!next[@"draftKey"]) return NO;
    }
    NSData *data = [NSPropertyListSerialization dataWithPropertyList:next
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
    // Only draft edits and local acknowledgements can wait for unlock. A new
    // outbound request must have a durable ID before it leaves the phone.
    if (code == errSecInteractionNotAllowed && defer) {
        self.localSavePending = YES;
        self.saved = item;
        return [self writePendingDraft];
    }
    if (code != errSecSuccess) return NO;
    if (self.localSavePending) [NSFileManager.defaultManager removeItemAtURL:pendingDraftURL() error:nil];
    self.localSavePending = NO;
    self.saved = next;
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
    self.cellularUntil=0;
    [NSFileManager.defaultManager removeItemAtURL:pendingDraftURL() error:nil];
    self.saved = nil;
    self.localSavePending = NO;
    self.authenticated=NO;
    [self.rediscovery cancel];
    self.rediscovery=nil;
    self.loadError = errSecSuccess;
    dispatch_async(self.queue, ^{
      oh_phone_free(self.handle);
      self.handle = NULL;
    });
    reply(@{@"connected" : @NO, @"host" : @"", @"mode" : @"https"}, nil);
}
- (void)call:(NSDictionary *)req then:(void (^)(NSDictionary *))done {
    NSData *bytes = [NSJSONSerialization dataWithJSONObject:req options:NSJSONWritingSortedKeys error:nil];
    if (!bytes || bytes.length > 128 * 1024) {
        done(@{@"ok" : @NO, @"error" : @"Request exceeds the phone limit.", @"status" : @400});
        return;
    }
    NSString *json = [[NSString alloc] initWithData:bytes encoding:NSUTF8StringEncoding];
    if(self.cellularUntil && self.cellularUntil <= NSProcessInfo.processInfo.systemUptime){
        self.cellularUntil=0;
        [self resetTransport];
    }
    BOOL cellular=self.cellularUntil!=0;
    NSDictionary *identity = self.saved;
    NSUInteger epoch = self.epoch;
    dispatch_async(self.queue, ^{
      if (!self.handle) {
          NSString *address=identity[@"desktop"];
          if (identity[@"relay"] && [identity[@"useRelay"] boolValue] && [address hasPrefix:@"nearby|"])
              address=[address stringByAppendingFormat:@"|%@",identity[@"relay"]];
          self.handle = oh_phone_new([identity[@"seed"] bytes], address.UTF8String, cellular);
      }
      NSString *result = self.handle ? takeString(oh_phone_call(self.handle, json.UTF8String)) : nil;
      NSDictionary *frame =
          result ? [NSJSONSerialization JSONObjectWithData:[result dataUsingEncoding:NSUTF8StringEncoding]
                                                   options:0
                                                     error:nil]
                 : nil;
      dispatch_async(dispatch_get_main_queue(), ^{
        if (epoch != self.epoch) {
            done(@{@"ok" : @NO, @"status" : @409, @"error" : @"Pairing changed."});
            return;
        }
        done([frame isKindOfClass:NSDictionary.class] ? frame : nil);
      });
    });
}
- (void)resetTransport {
    dispatch_async(self.queue,^{oh_phone_free(self.handle); self.handle=NULL;});
}
- (void)nearby:(NSDictionary *)device reply:(OHReply)reply {
    if(self.remembered){reply(nil,@"Forget your current Mac before pairing another one.");return;}
    NSMutableData *seed=[NSMutableData dataWithLength:32];
    if(![device[@"desktop"] hasPrefix:@"nearby|"]||SecRandomCopyBytes(kSecRandomDefault,32,seed.mutableBytes)!=errSecSuccess ||
       ![self save:@{@"desktop":device[@"desktop"],@"name":device[@"name"],@"seed":seed,@"starting":@YES}]){
        reply(nil,@"Unlock your iPhone to save this connection.");return;
    }
    self.epoch++;
    [self call:@{@"action":@"nearbyPair"} then:^(NSDictionary *frame){
        NSString *code=frame[@"comparison"];
        if(![frame[@"ok"] isEqual:@YES]||![code isKindOfClass:NSString.class]||code.length!=9||![frame[@"value"][@"state"] isEqual:@"pending"]){
            [self forget:^(id result,NSString *error){reply(nil,error?:@"Pairing didn’t start. On the Mac, choose Devices → Add iPhone and try again.");}];
            return;
        }
        NSMutableDictionary *record=[self.saved mutableCopy];
        [record removeObjectForKey:@"starting"];
        record[@"comparison"]=code;
        if(![self save:record]){reply(nil,@"Couldn’t save this connection. Pair again.");return;}
        [self session:reply];
    }];
}
- (void)rediscover {
    if(self.rediscovery)return;
    NSUInteger epoch=self.epoch;
    NSString *key=[self.saved[@"desktop"] componentsSeparatedByString:@"|"][1];
    self.rediscovery=[NearbyBrowser new];
    [self.rediscovery find:key completion:^(NSArray *results,NSString *error){
        self.rediscovery=nil;
        if(epoch!=self.epoch||!results.count)return;
        NSMutableDictionary *updated=[self.saved mutableCopy];
        updated[@"desktop"]=results.firstObject[@"desktop"];
        if([self save:updated])[self resetTransport];
    }];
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
        reply(nil, @"Use the pairing code from Devices → Advanced · Tailscale on your Mac.");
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
    if (self.localSavePending) [self save:self.saved];
    if (!self.saved) {
        reply(@{@"connected": @NO, @"mode": @"paired", @"state": self.loadError == errSecDecode ? @"unreadable" : @"locked"}, nil);
        return;
    }
    if(self.saved[@"starting"]){[self forget:^(id r,NSString *err){reply(r,err);}];return;}
    BOOL local=[self.saved[@"desktop"] hasPrefix:@"nearby|"];
    NSString *invite = self.saved[@"invite"];
    NSDictionary *req =
        invite ? @{@"action" : @"pair", @"invite" : invite, @"name" : @"iPhone"} : @{@"action" : @"session"};
    NSUInteger epoch = self.epoch;
    [self call:req
          then:^(NSDictionary *frame) {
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
            if(local && !frame){
                // Drop stale sockets after a Wi-Fi / mobile network change. Away from
                // home, local discovery won't find the Mac to trigger a reset.
                if([self.saved[@"useRelay"] boolValue])[self resetTransport];
                if(!self.cellularUntil)[self rediscover];
            }
            self.authenticated=[state isEqual:@"paired"] && [v[@"connected"] isEqual:@YES];
            if(self.authenticated && local){
                NSMutableDictionary *updated=[self.saved mutableCopy];
                [updated removeObjectForKey:@"comparison"];
                if([v[@"relay"] isKindOfClass:NSString.class] && [v[@"relay"] length]<300)updated[@"relay"]=v[@"relay"];
                if(![v[@"away"] boolValue]){self.cellularUntil=0;[updated removeObjectForKey:@"useRelay"];[updated removeObjectForKey:@"relay"];}
                if(![updated isEqual:self.saved]){
                    BOOL reload=[self.saved[@"useRelay"] boolValue];
                    if([self save:updated]&&reload)[self resetTransport];
                }
            }
            if (local && [state isEqual:@"revoked"]) {
                NSString *mac=self.saved[@"name"] ?: @"Your Mac";
                [self forget:^(id result,NSString *error) {
                    if(error){reply(nil,error);return;}
                    reply(@{@"mode":@"paired",@"state":@"revoked",@"host":mac,@"nearby":@YES,
                            @"canFind":@YES,@"canEnterCode":@YES,@"connected":@NO},nil);
                }];
                return;
            }
            if([@[@"revoked",@"unknown",@"expired"] containsObject:state]&&self.saved[@"draft"]){
                NSMutableDictionary *clear=[self.saved mutableCopy];
                [clear removeObjectForKey:@"draft"];
                [self save:clear];
            }
            // The same saved pairing must remain recognizable even when no socket can be opened.
            NSString *fingerprint = oh_phone_fingerprint([self.saved[@"seed"] bytes]);
            NSMutableArray *groups = [NSMutableArray array];
            if (hexID(fingerprint))
                for (NSUInteger i = 0; i < 64; i += 8)
                    [groups addObject:[fingerprint substringWithRange:NSMakeRange(i, 8)]];
            reply(
                @{
                    @"mode" : @"paired",
                    @"state" : state,
                    @"connected" : @([state isEqual:@"paired"] && [v[@"connected"] isEqual:@YES]),
                    @"host" : self.saved[@"name"] ?: self.saved[@"desktop"],
                    @"canFind" : @YES, @"nearby" : @(local), @"comparison": self.saved[@"comparison"] ?: @"",
                    @"handoff": v[@"handoff"] ?: @"",
                    @"draft": self.authenticated ? (self.saved[@"draft"] ?: @{}) : @{},
                    @"approvals": (local ? [v[@"approvals"] isEqual:@YES] : ![v[@"approvals"] isEqual:@NO]) ? @YES : @NO,
                    @"cellularTest": @(self.cellularUntil>0),
                    @"route": frame[@"route"] ?: @"",
                    @"relayAvailable": self.saved[@"relay"] ? @YES : @NO,@"useRelay":self.saved[@"useRelay"] ?: @NO,
                    @"fingerprint" : [groups componentsJoinedByString:@" "]
                },
                nil);
          }];
}
- (void)perform:(NSDictionary *)message reply:(OHReply)reply {
    NSString *action = message[@"action"];
    if([action isEqual:@"cancelPairing"] && self.saved[@"comparison"]){
        NSUInteger epoch=self.epoch;
        [self call:@{@"action":@"cancelPairing"} then:^(NSDictionary *frame){
            if(epoch!=self.epoch){reply(nil,@"Pairing changed.");return;}
            [self forget:reply];
        }];
        return;
    }
    if([action isEqual:@"draft"] && self.saved && !self.saved[@"invite"] && !self.saved[@"comparison"]){
        NSDictionary *draft=message[@"value"];
        if(![draft isKindOfClass:NSDictionary.class]||[NSJSONSerialization dataWithJSONObject:draft options:0 error:nil].length>64000){reply(nil,@"Draft too long.");return;}
        NSMutableDictionary *record=[self.saved mutableCopy];
        if(draft.count)record[@"draft"]=draft;else [record removeObjectForKey:@"draft"];
        if(![self save:record deferWhenLocked:YES]){reply(nil,@"Unlock your iPhone to save this draft.");return;}
        reply(@{},nil);return;
    }
    if([action isEqual:@"cellularTest"] && [self.saved[@"useRelay"] boolValue] && self.saved[@"relay"]){
        BOOL start=[message[@"enabled"] isEqual:@YES];
        if(start&&!self.authenticated){reply(nil,@"Reconnect before testing cellular.");return;}
        [self.rediscovery cancel];
        self.rediscovery=nil;
        self.cellularUntil=start ? NSProcessInfo.processInfo.systemUptime+120 : 0;
        if(start){
            NSTimeInterval deadline=self.cellularUntil;
            __weak PairedPhone *weakPhone=self;
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW,120*NSEC_PER_SEC),dispatch_get_main_queue(),^{
                PairedPhone *phone=weakPhone;
                if(phone.cellularUntil==deadline){
                    phone.cellularUntil=0;
                    [phone resetTransport];
                }
            });
        }
        [self resetTransport];
        reply(@{@"cellularTest":@(start)},nil);return;
    }
    if([action isEqual:@"relay"]&&self.saved[@"relay"]){
        NSMutableDictionary *record=[self.saved mutableCopy];
        record[@"useRelay"]=@([message[@"enabled"] isEqual:@YES]);
        if(![self save:record]){reply(nil,@"Couldn’t save your relay preference.");return;}
        self.cellularUntil=0;
        [self resetTransport];
        reply(@{@"useRelay":record[@"useRelay"]},nil);return;
    }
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
            if (![self save:updated deferWhenLocked:YES]) {
                reply(nil, @"Unlock the phone to acknowledge delivery.");
                return;
            }
        }
        reply(@{@"ok" : @YES}, nil);
        return;
    }
    NSDictionary *fields = @{
        @"opened" : @[ @"id" ],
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
                reply(nil, @"128 requests have unconfirmed delivery. Retry a previous request with the same contents, or check Chats before forgetting this Mac.");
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
          then:^(NSDictionary *frame) {
            if (epoch != self.epoch) {
                reply(nil, @"Pairing changed.");
                return;
            }
            if (!frame) {
                if ([action isEqual:@"create"]) {
                    reply(nil, @"Delivery is unconfirmed. When you’re online, send the same message again without editing it. If your Mac already received it, it won’t run twice.");
                } else {
                    reply(nil, digest ? @"Delivery is unconfirmed. Retry the same request to check its receipt."
                                      : @"The desktop is offline or unreachable.");
                }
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
                // A definitive rejection releases the draft's original reply target.
                if ([action isEqual:@"create"] && req[@"replyToRunId"]) {
                    NSString *reason = [frame[@"error"] isKindOfClass:NSString.class] ? frame[@"error"] : nil;
                    reply(@{@"rejected" : reason.length ? reason : @"The Mac declined this reply."}, nil);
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
