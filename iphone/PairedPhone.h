#import "WorkspaceConnection.h"

@interface PairedPhone : NSObject
@property(nonatomic, readonly) BOOL remembered;
- (void)nearby:(NSDictionary *)device reply:(OHReply)reply;
- (void)pair:(NSString *)invitation reply:(OHReply)reply;
- (void)session:(OHReply)reply;
- (void)resetTransport;
- (void)perform:(NSDictionary *)message reply:(OHReply)reply;
- (void)forget:(OHReply)reply;
@end
