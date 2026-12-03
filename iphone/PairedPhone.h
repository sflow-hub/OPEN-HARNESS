#import "WorkspaceConnection.h"

@interface PairedPhone : NSObject
@property(nonatomic, readonly) BOOL remembered;
- (void)pair:(NSString *)invitation reply:(OHReply)reply;
- (void)session:(OHReply)reply;
- (void)perform:(NSDictionary *)message reply:(OHReply)reply;
- (void)forget:(OHReply)reply;
@end
