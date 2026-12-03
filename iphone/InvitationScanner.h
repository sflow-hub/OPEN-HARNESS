#import <UIKit/UIKit.h>
@interface InvitationScanner : UIViewController
@property(nonatomic, copy) void (^finish)(NSString *);
@end
