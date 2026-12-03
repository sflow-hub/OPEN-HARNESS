#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>
#import "WorkspaceConnection.h"
#import "PairedPhone.h"
#import "InvitationScanner.h"

@interface HarnessViewController : UIViewController <WKNavigationDelegate, WKScriptMessageHandlerWithReply>
@property (nonatomic, strong) WKWebView *web;
@property (nonatomic, strong) NSURL *page;
@property (nonatomic, strong) WorkspaceConnection *workspace;
@property (nonatomic, strong) PairedPhone *phone;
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
        [self.web.bottomAnchor constraintEqualToAnchor:safe.bottomAnchor],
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
    } else if ([action isEqual:@"pair"]) {
        if(self.phone.remembered || [self.workspace.status[@"connected"] boolValue] || self.presentedViewController){reply(nil,@"Disconnect the current workspace first.");return;}
        InvitationScanner *scanner=[InvitationScanner new];scanner.modalPresentationStyle=UIModalPresentationFullScreen;
        scanner.finish=^(NSString *value){if(value)[self.phone pair:value reply:reply];else reply(nil,@"Pairing cancelled.");};
        [self presentViewController:scanner animated:YES completion:nil];
    }
    else if ([action isEqual:@"connect"]) { [self askToConnect:reply]; }
    else if ([action isEqual:@"disconnect"]) { if(self.phone.remembered) [self.phone forget:reply]; else { [self.workspace disconnect]; reply(self.workspace.status, nil); } }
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
        field.text = [NSUserDefaults.standardUserDefaults stringForKey:@"workspaceOrigin"];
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
        reply(nil, @"Connection cancelled.");
    }]];
    [form addAction:[UIAlertAction actionWithTitle:@"Connect" style:UIAlertActionStyleDefault handler:^(UIAlertAction *action) {
        NSArray<UITextField *> *fields = weakForm.textFields;
        NSURL *origin = [WorkspaceConnection originFromString:fields.firstObject.text];
        NSString *token = fields.lastObject.text;
        fields.lastObject.text = @"";
        [self.workspace connectTo:origin token:token reply:^(id result, NSString *error) {
            if (!error) [NSUserDefaults.standardUserDefaults setObject:origin.absoluteString forKey:@"workspaceOrigin"];
            reply(result, error);
        }];
    }]];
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
