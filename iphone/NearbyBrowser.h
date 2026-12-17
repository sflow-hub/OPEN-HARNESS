#import <Foundation/Foundation.h>
@interface NearbyBrowser : NSObject <NSNetServiceBrowserDelegate, NSNetServiceDelegate>
- (void)find:(NSString *)key completion:(void (^)(NSArray<NSDictionary *> *results, NSString *error))completion;
- (void)cancel;
@end
