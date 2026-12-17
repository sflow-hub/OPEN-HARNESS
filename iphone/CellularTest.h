#import <Foundation/Foundation.h>

// Temporary, authenticated loopback adapter for Iroh's TLS connection to one pinned relay.
@interface CellularTest : NSObject
@property(nonatomic, readonly) uint16_t port;
@property(atomic, readonly) BOOL verified;
@property(nonatomic, readonly) NSString *nonce;
- (instancetype)initWithRelay:(NSString *)relay;
@end
