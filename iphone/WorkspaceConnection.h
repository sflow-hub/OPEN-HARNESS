#import <Foundation/Foundation.h>

typedef void (^OHReply)(id result, NSString *errorMessage);

@interface WorkspaceConnection : NSObject <NSURLSessionTaskDelegate>
@property (nonatomic, readonly, copy) NSDictionary *status;
+ (NSURL *)originFromString:(NSString *)input;
- (void)connectTo:(NSURL *)origin token:(NSString *)token reply:(OHReply)reply;
- (void)perform:(NSDictionary *)message reply:(OHReply)reply;
- (void)disconnect;
@end
