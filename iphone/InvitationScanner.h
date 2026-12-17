#import <UIKit/UIKit.h>
@interface InvitationScanner : UIViewController
@property(nonatomic, copy) void (^finish)(NSString *);
+ (void)enterCodeFrom:(UIViewController *)presenter completion:(void (^)(NSString *))completion;
@end
