#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>
#import "WorkspaceConnection.h"
#import "PairedPhone.h"
#import "NearbyBrowser.h"
#import "InvitationScanner.h"

@interface HarnessViewController : UIViewController <WKNavigationDelegate, WKScriptMessageHandlerWithReply>
@property (nonatomic, strong) WKWebView *web;
@property (nonatomic, strong) NSURL *page;
@property (nonatomic, strong) WorkspaceConnection *workspace;
@property (nonatomic, strong) PairedPhone *phone;
@property (nonatomic, copy) NSString *pendingOrigin;
@property (nonatomic, strong) NearbyBrowser *browser;
@end

@implementation HarnessViewController
- (void)viewDidLoad {
    [super viewDidLoad];
    self.view.backgroundColor = UIColor.systemBackgroundColor;
    self.workspace = [WorkspaceConnection new];
    self.phone = [PairedPhone new];
    WKWebViewConfiguration *config = [WKWebViewConfiguration new];
    config.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
    [config.userContentController addScriptMessageHandlerWithReply:self contentWorld:WKContentWorld.pageWorld name:@"harness"];
    self.web = [[WKWebView alloc] initWithFrame:CGRectZero configuration:config];
    self.web.navigationDelegate = self;
    self.web.allowsLinkPreview = NO;
    self.web.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:self.web];
    UILayoutGuide *safe = self.view.safeAreaLayoutGuide;
    [NSLayoutConstraint activateConstraints:@[
        [self.web.topAnchor constraintEqualToAnchor:safe.topAnchor],
        // Keep the header in place when iOS presents the keyboard or its hardware keyboard toolbar.
        [self.web.bottomAnchor constraintEqualToAnchor:self.view.keyboardLayoutGuide.topAnchor],
        [self.web.leadingAnchor constraintEqualToAnchor:safe.leadingAnchor],
        [self.web.trailingAnchor constraintEqualToAnchor:safe.trailingAnchor]
    ]];
    self.page = [NSBundle.mainBundle URLForResource:@"index" withExtension:@"html" subdirectory:@"web"];
    [self loadApp];
}

- (void)loadApp {
    if (self.page) [self.web loadFileURL:self.page allowingReadAccessToURL:self.page.URLByDeletingLastPathComponent];
}

- (BOOL)isAppPage:(NSURL *)url {
    return url.isFileURL && [url.URLByStandardizingPath.path isEqualToString:self.page.URLByStandardizingPath.path];
}

- (void)webView:(WKWebView *)view decidePolicyForNavigationAction:(WKNavigationAction *)action
 decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    BOOL allow = action.targetFrame.isMainFrame && [self isAppPage:action.request.URL];
    decisionHandler(allow ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)view { [self loadApp]; }

- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message
 replyHandler:(void (^)(id, NSString *))reply {
    if (message.webView != self.web || !message.frameInfo.isMainFrame || ![self isAppPage:message.frameInfo.request.URL] ||
        ![message.body isKindOfClass:NSDictionary.class]) { reply(nil, @"Unknown app view."); return; }
    id action = message.body[@"action"];
    if ([action isEqual:@"session"]) {
        if(self.phone.remembered) [self.phone session:reply]; else reply(self.workspace.status, nil);
    } else if ([action isEqual:@"nearby"]) {
        if(self.phone.remembered||[self.workspace.status[@"connected"] boolValue]||self.presentedViewController){reply(nil,@"Disconnect first.");return;}
        UIAlertController *list=[UIAlertController alertControllerWithTitle:@"Find my Mac" message:@"Looking on this Wi-Fi network…" preferredStyle:UIAlertControllerStyleAlert];
        self.browser=[NearbyBrowser new];
        [list addAction:[UIAlertAction actionWithTitle:@"Cancel" style:UIAlertActionStyleCancel handler:^(UIAlertAction *a){
            [self.browser cancel]; reply(self.workspace.status,nil);
        }]];
        [self presentViewController:list animated:YES completion:nil];
        [self.browser find:nil completion:^(NSArray<NSDictionary *> *results,NSString *error){
            list.message=results.count?@"Choose the name shown in Devices on your Mac.":(error?:@"No Mac found. Choose Devices → Add iPhone on the Mac. Check Wi-Fi and allow Local Network access for Open Harness in Settings.");
            for(NSDictionary *device in results){
                [list addAction:[UIAlertAction actionWithTitle:device[@"name"] style:UIAlertActionStyleDefault handler:^(UIAlertAction *a){
                    [self.phone nearby:device reply:reply];
                }]];
            }
        }];
    } else if ([action isEqual:@"pair"]) {
        if(self.phone.remembered || [self.workspace.status[@"connected"] boolValue] || self.presentedViewController){reply(nil,@"Disconnect the current workspace first.");return;}
        void (^finish)(NSString *) = ^(NSString *value) {
            if (value) [self.phone pair:value reply:reply];
            else reply(self.workspace.status, nil);
        };
        if ([message.body[@"manual"] isEqual:@YES]) {
            [InvitationScanner enterCodeFrom:self completion:finish];
            return;
        }
        InvitationScanner *scanner=[InvitationScanner new];scanner.modalPresentationStyle=UIModalPresentationFullScreen;
        scanner.finish=finish;
        [self presentViewController:scanner animated:YES completion:nil];
    }
    else if ([action isEqual:@"connect"]) { [self askToConnect:reply]; }
    else if ([action isEqual:@"disconnect"]) {
        self.pendingOrigin = nil;
        if (self.phone.remembered) {
            if(self.presentedViewController){reply(nil, @"Close the open dialog first.");return;}
            UIAlertController *alert=[UIAlertController alertControllerWithTitle:@"Forget this Mac?"
                message:@"This removes the connection and unsent drafts from this iPhone. You’ll need to pair again."
                preferredStyle:UIAlertControllerStyleAlert];
            [alert addAction:[UIAlertAction actionWithTitle:@"Cancel" style:UIAlertActionStyleCancel handler:^(UIAlertAction *a){
                reply(@{@"cancelled":@YES},nil);
            }]];
            [alert addAction:[UIAlertAction actionWithTitle:@"Forget Mac" style:UIAlertActionStyleDestructive handler:^(UIAlertAction *a){
                [self.phone forget:^(id result, NSString *error) { reply(error ? nil : self.workspace.status,error); }];
            }]];
            [self presentViewController:alert animated:YES completion:nil];
        }
        else { [self.workspace disconnect]; reply(self.workspace.status, nil); }
    }
    else if(self.phone.remembered){[self.phone perform:message.body reply:reply];}
    else { [self.workspace perform:message.body reply:reply]; }
}

- (void)askToConnect:(OHReply)reply {
    if (self.phone.remembered || self.presentedViewController || [self.workspace.status[@"connected"] boolValue]) {
        reply(nil, @"Disconnect the current session before connecting again."); return;
    }
    UIAlertController *form = [UIAlertController alertControllerWithTitle:@"Connect to Open Harness"
        message:@"Enter your coordinator’s HTTPS address and operator token. The token stays in memory for this app session."
        preferredStyle:UIAlertControllerStyleAlert];
    [form addTextFieldWithConfigurationHandler:^(UITextField *field) {
        field.placeholder = @"https://agents.example.com";
        field.accessibilityLabel = @"Coordinator HTTPS address";
        field.text = self.pendingOrigin ?: [NSUserDefaults.standardUserDefaults stringForKey:@"workspaceOrigin"];
        field.keyboardType = UIKeyboardTypeURL;
        field.autocapitalizationType = UITextAutocapitalizationTypeNone;
        field.autocorrectionType = UITextAutocorrectionTypeNo;
        field.clearButtonMode = UITextFieldViewModeWhileEditing;
    }];
    [form addTextFieldWithConfigurationHandler:^(UITextField *field) {
        field.placeholder = @"Operator token";
        field.accessibilityLabel = @"Operator token";
        field.secureTextEntry = YES;
        field.autocapitalizationType = UITextAutocapitalizationTypeNone;
        field.autocorrectionType = UITextAutocorrectionTypeNo;
    }];
    __weak UIAlertController *weakForm = form;
    [form addAction:[UIAlertAction actionWithTitle:@"Cancel" style:UIAlertActionStyleCancel handler:^(UIAlertAction *action) {
        self.pendingOrigin = nil;
        reply(self.workspace.status, nil);
    }]];
    UIAlertAction *connect = [UIAlertAction actionWithTitle:@"Connect" style:UIAlertActionStyleDefault handler:^(UIAlertAction *action) {
        NSArray<UITextField *> *fields = weakForm.textFields;
        NSURL *origin = [WorkspaceConnection originFromString:fields.firstObject.text];
        NSString *token = fields.lastObject.text;
        fields.lastObject.text = @"";
        [self.workspace connectTo:origin token:token reply:^(id result, NSString *error) {
            self.pendingOrigin = error ? origin.absoluteString : nil;
            if (!error) [NSUserDefaults.standardUserDefaults setObject:origin.absoluteString forKey:@"workspaceOrigin"];
            reply(result, error);
        }];
    }];
    connect.enabled = NO;
    [form addAction:connect];
    for (UITextField *field in form.textFields) {
        [field addAction:[UIAction actionWithHandler:^(UIAction *action) {
            NSArray<UITextField *> *fields = weakForm.textFields;
            NSString *token = [fields.lastObject.text stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
            connect.enabled = [WorkspaceConnection originFromString:fields.firstObject.text] != nil &&
                token.length && [token rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location == NSNotFound;
        }] forControlEvents:UIControlEventEditingChanged];
    }
    [self presentViewController:form animated:YES completion:nil];
}
@end

@interface HarnessApp : UIResponder <UIApplicationDelegate>
@property (nonatomic, strong) UIWindow *window;
@property (nonatomic, strong) UIView *privacyCover;
@end

@implementation HarnessApp
- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)options {
    self.window = [[UIWindow alloc] initWithFrame:UIScreen.mainScreen.bounds];
    self.window.rootViewController = [HarnessViewController new];
    [self.window makeKeyAndVisible];
    return YES;
}
- (void)applicationDidEnterBackground:(UIApplication *)application {
    // Close the old connection on the serial queue after any pending send.
    HarnessViewController *controller = (HarnessViewController *)self.window.rootViewController;
    [controller.phone resetTransport];
    if (self.privacyCover) return;
    self.privacyCover = [[UIView alloc] initWithFrame:self.window.bounds];
    self.privacyCover.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    self.privacyCover.backgroundColor = UIColor.systemBackgroundColor;
    [self.window addSubview:self.privacyCover];
}
- (void)applicationDidBecomeActive:(UIApplication *)application {
    [self.privacyCover removeFromSuperview];
    self.privacyCover = nil;
}
@end

int main(int argc, char **argv) {
    @autoreleasepool {
        return UIApplicationMain(argc, argv, nil, NSStringFromClass(HarnessApp.class));
    }
}
