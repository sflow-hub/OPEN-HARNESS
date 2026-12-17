// Requests run on PairedPhone's serial transport queue. The Keychain identity belongs to one HTTPS origin.
#import <Foundation/Foundation.h>
#import "CellularTest.h"
#import <CommonCrypto/CommonDigest.h>
#include <stdlib.h>
#include <string.h>

extern void *oh_link_new(const uint8_t *,const char *,uint16_t,const char *);
extern char *oh_link_call(void *,const char *);
extern void oh_link_response_free(char *);
extern void oh_link_free(void *);
@interface OHNoRedirect : NSObject <NSURLSessionTaskDelegate>
@end
@implementation OHNoRedirect
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task
 willPerformHTTPRedirection:(NSHTTPURLResponse *)response newRequest:(NSURLRequest *)request
 completionHandler:(void (^)(NSURLRequest *))completionHandler { completionHandler(nil); }
@end

@interface OHTransport : NSObject
@property(nonatomic, strong) NSURLSession *session;
@property(nonatomic, copy) NSString *credential;
@property(nonatomic, strong) NSURL *url;
@property(nonatomic) void *nearby;
@property(nonatomic,strong) CellularTest *test;
@end
@implementation OHTransport
@end

static NSString *hexBytes(const uint8_t *bytes, size_t length) {
    NSMutableString *result = [NSMutableString stringWithCapacity:2 * length];
    for (size_t i = 0; i < length; i++) [result appendFormat:@"%02x", bytes[i]];
    return result;
}

void *oh_phone_new(const uint8_t *seed, const char *origin, BOOL cellular) {
    if (!seed || !origin) return NULL;
    OHTransport *link = [OHTransport new];
    link.credential = hexBytes(seed, 32);
    if(strncmp(origin,"nearby|",7)==0){
        if(cellular){
            NSArray *parts=[[NSString stringWithUTF8String:origin] componentsSeparatedByString:@"|"];
            if(parts.count!=4)return NULL;
            link.test=[[CellularTest alloc] initWithRelay:parts.lastObject];
            if(!link.test)return NULL;
        }
        link.nearby=oh_link_new(seed,origin,link.test.port,link.test.nonce.UTF8String);
        if(!link.nearby)return NULL;
        return (__bridge_retained void *)link;
    }
    if(cellular)return NULL;
    link.url = [[NSURL URLWithString:[NSString stringWithUTF8String:origin]] URLByAppendingPathComponent:@"phone/request"];
    NSURLSessionConfiguration *cfg = [NSURLSessionConfiguration ephemeralSessionConfiguration];
    cfg.HTTPCookieStorage = nil;
    cfg.URLCredentialStorage = nil;
    cfg.URLCache = nil;
    cfg.timeoutIntervalForRequest = 12;
    cfg.timeoutIntervalForResource = 18;
    link.session = [NSURLSession sessionWithConfiguration:cfg delegate:[OHNoRedirect new] delegateQueue:nil];
    return (__bridge_retained void *)link;
}
char *oh_phone_id(const void *ptr) {
    if (!ptr) return NULL;
    OHTransport *link = (__bridge OHTransport *)ptr;
    unsigned char digest[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(link.credential.UTF8String, (CC_LONG)link.credential.length, digest);
    return strdup(hexBytes(digest, sizeof(digest)).UTF8String);
}
char *oh_phone_call(const void *ptr, const char *json) {
    if (!ptr || !json) return NULL;
    OHTransport *link = (__bridge OHTransport *)ptr;
    if(link.nearby){
        char *reply=oh_link_call(link.nearby,json);
        if(!reply)return NULL;
        // An authenticated response alone cannot attest to the interface used.
        char *copy=(!link.test || link.test.verified) ? strdup(reply) : NULL;
        oh_link_response_free(reply);
        return copy;
    }
    NSMutableURLRequest *r = [NSMutableURLRequest requestWithURL:link.url];
    r.HTTPMethod = @"POST";
    r.HTTPBody = [NSData dataWithBytes:json length:strlen(json)];
    [r setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
    [r setValue:[@"Bearer " stringByAppendingString:link.credential] forHTTPHeaderField:@"Authorization"];
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    __block NSString *reply = nil;
    NSURLSessionDataTask *task = [link.session dataTaskWithRequest:r completionHandler:^(NSData *body, NSURLResponse *response, NSError *error) {
        if (!error && [response isKindOfClass:NSHTTPURLResponse.class] && [response.URL isEqual:link.url] &&
            [response.MIMEType isEqualToString:@"application/json"] && body.length <= 5 * 1024 * 1024)
            reply = [[NSString alloc] initWithData:body encoding:NSUTF8StringEncoding];
        dispatch_semaphore_signal(done);
    }];
    [task resume];
    if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 22 * NSEC_PER_SEC))) {
        [task cancel];
        return NULL;
    }
    return reply.UTF8String ? strdup(reply.UTF8String) : NULL;
}
void oh_phone_string_free(char *text) { free(text); }
void oh_phone_free(void *ptr) {
    if (!ptr) return;
    OHTransport *link = (__bridge_transfer OHTransport *)ptr;
    if(link.nearby)oh_link_free(link.nearby);
    [link.session invalidateAndCancel];
}
