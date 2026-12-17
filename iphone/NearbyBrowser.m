#import "NearbyBrowser.h"
#import <arpa/inet.h>

@interface NearbyBrowser ()
@property(nonatomic,strong) NSNetServiceBrowser *browser;
@property(nonatomic,strong) NSMutableSet<NSNetService *> *services;
@property(nonatomic,strong) NSMutableDictionary *results;
@property(nonatomic,copy) NSString *key;
@property(nonatomic,copy) void (^completion)(NSArray *,NSString *);
@end

@implementation NearbyBrowser
- (void)cancel {
    [self.browser stop];
    self.browser.delegate = nil;
    for(NSNetService *service in self.services){ service.delegate = nil; [service stop]; }
    self.browser = nil;
    self.completion = nil;
}
- (void)finish:(NSString *)error {
    void (^callback)(NSArray *,NSString *)=self.completion;
    NSArray *found=self.results.allValues;
    [self cancel];
    if(callback) callback(found,error);
}
- (void)find:(NSString *)key completion:(void (^)(NSArray<NSDictionary *> *, NSString *))completion {
    [self cancel];
    self.key=key;
    self.results=[NSMutableDictionary new];
    self.services=[NSMutableSet new];
    self.completion=completion;
    self.browser=[NSNetServiceBrowser new];
    self.browser.delegate=self;
    [self.browser searchForServicesOfType:@"_ohchat._udp." inDomain:@"local."];
    NSNetServiceBrowser *current=self.browser;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,(key ? 4 : 10)*NSEC_PER_SEC),dispatch_get_main_queue(),^{
        if(self.browser==current) [self finish:nil];
    });
}
- (void)netServiceBrowser:(NSNetServiceBrowser *)b didNotSearch:(NSDictionary *)error {
    if(b==self.browser) [self finish:@"Allow Local Network access for Open Harness in Settings, then tap Find my Mac again."];
}
- (void)netServiceBrowser:(NSNetServiceBrowser *)b didFindService:(NSNetService *)s moreComing:(BOOL)more {
    if(b!=self.browser||self.services.count>=24)return;
    [self.services addObject:s];
    s.delegate=self;
    [s resolveWithTimeout:5];
}
- (void)netServiceDidResolveAddress:(NSNetService *)service {
    if(![self.services containsObject:service]||!service.TXTRecordData)return;
    NSData *raw=[NSNetService dictionaryFromTXTRecordData:service.TXTRecordData][@"key"];
    NSString *key=raw.length==64 ? [[NSString alloc] initWithData:raw encoding:NSASCIIStringEncoding]:nil;
    if(!key || [key rangeOfCharacterFromSet:[NSCharacterSet characterSetWithCharactersInString:@"0123456789abcdef"].invertedSet].location!=NSNotFound || (self.key&&![key isEqual:self.key]))return;
    for(NSData *data in service.addresses){
        const struct sockaddr_in *addr=data.bytes;
        if(data.length<sizeof(*addr)||addr->sin_family!=AF_INET)continue;
        char ip[INET_ADDRSTRLEN];
        if(!inet_ntop(AF_INET,&addr->sin_addr,ip,sizeof(ip))) continue;
        NSString *origin=[NSString stringWithFormat:@"nearby|%@|%s:%d",key,ip,ntohs(addr->sin_port)];
        self.results[key]=@{@"name":[@"Open Harness Mac " stringByAppendingString:[key substringToIndex:5]],@"desktop":origin};
        if(self.key){[self finish:nil];return;}
        NSNetServiceBrowser *current=self.browser;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW,700*NSEC_PER_MSEC),dispatch_get_main_queue(),^{
            if(self.browser==current)[self finish:nil];
        });
        return;
    }
}
@end
