#import "InvitationScanner.h"
#import <AVFoundation/AVFoundation.h>

@interface InvitationScanner () <AVCaptureMetadataOutputObjectsDelegate>
@property(nonatomic, strong) AVCaptureSession *capture;
@property(nonatomic, strong) AVCaptureVideoPreviewLayer *preview;
@property(nonatomic, strong) UILabel *instructions;
@property(nonatomic, strong) dispatch_queue_t camera;
@property(nonatomic) BOOL ended;
@end
@implementation InvitationScanner
- (void)viewDidLoad {
    [super viewDidLoad];
    self.camera = dispatch_queue_create("org.openharness.camera", DISPATCH_QUEUE_SERIAL);
    self.view.backgroundColor = UIColor.blackColor;
    UILabel *label = [UILabel new];
    label.text = @"Scan the QR code under Devices on your Mac.";
    label.numberOfLines = 0;
    label.textAlignment = NSTextAlignmentCenter;
    label.textColor = UIColor.whiteColor;
    label.backgroundColor = [UIColor colorWithWhite:0 alpha:.65];
    self.instructions = label;
    UIButton *cancel = [UIButton buttonWithType:UIButtonTypeSystem];
    [cancel setTitle:@"Cancel" forState:UIControlStateNormal];
    [cancel addTarget:self action:@selector(cancel) forControlEvents:UIControlEventTouchUpInside];
    UIButton *paste = [UIButton buttonWithType:UIButtonTypeSystem];
    [paste setTitle:@"Enter code" forState:UIControlStateNormal];
    [paste addTarget:self action:@selector(enterCode) forControlEvents:UIControlEventTouchUpInside];
    UIStackView *buttons = [[UIStackView alloc] initWithArrangedSubviews:@[ cancel, paste ]];
    buttons.distribution = UIStackViewDistributionFillEqually;
    buttons.backgroundColor = UIColor.systemBackgroundColor;
    for (UIView *v in @[ label, buttons ]) {
        v.translatesAutoresizingMaskIntoConstraints = NO;
        [self.view addSubview:v];
    }
    UILayoutGuide *safe = self.view.safeAreaLayoutGuide;
    [NSLayoutConstraint activateConstraints:@[
        [label.topAnchor constraintEqualToAnchor:safe.topAnchor constant:18],
        [label.leadingAnchor constraintEqualToAnchor:safe.leadingAnchor],
        [label.trailingAnchor constraintEqualToAnchor:safe.trailingAnchor],
        [buttons.bottomAnchor constraintEqualToAnchor:safe.bottomAnchor],
        [buttons.leadingAnchor constraintEqualToAnchor:safe.leadingAnchor],
        [buttons.trailingAnchor constraintEqualToAnchor:safe.trailingAnchor],
        [buttons.heightAnchor constraintEqualToConstant:54]
    ]];
    [AVCaptureDevice requestAccessForMediaType:AVMediaTypeVideo
                             completionHandler:^(BOOL granted) {
                               dispatch_async(dispatch_get_main_queue(), ^{
                                 if (self.ended)
                                     return;
                                 if (!granted) {
                                     self.instructions.text =
                                         @"Camera access is off. Enter the desktop pairing code below.";
                                     return;
                                 }
                                 [self startCamera];
                               });
                             }];
}
- (void)startCamera {
    AVCaptureDevice *device = [AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeVideo];
    AVCaptureDeviceInput *input = device ? [AVCaptureDeviceInput deviceInputWithDevice:device error:nil] : nil;
    AVCaptureSession *session = [AVCaptureSession new];
    AVCaptureMetadataOutput *output = [AVCaptureMetadataOutput new];
    if (!input || ![session canAddInput:input]) {
        self.instructions.text = @"Camera unavailable. Enter the desktop pairing code below.";
        return;
    }
    [session addInput:input];
    if (![session canAddOutput:output]) {
        self.instructions.text = @"QR scanning is unavailable. Enter the desktop pairing code below.";
        return;
    }
    [session addOutput:output];
    if (![output.availableMetadataObjectTypes containsObject:AVMetadataObjectTypeQRCode]) {
        self.instructions.text = @"QR scanning is unavailable. Enter the desktop pairing code below.";
        return;
    }
    [output setMetadataObjectsDelegate:self queue:dispatch_get_main_queue()];
    output.metadataObjectTypes = @[ AVMetadataObjectTypeQRCode ];
    self.capture = session;
    self.preview = [AVCaptureVideoPreviewLayer layerWithSession:session];
    self.preview.videoGravity = AVLayerVideoGravityResizeAspectFill;
    [self.view.layer insertSublayer:self.preview atIndex:0];
    self.preview.frame = self.view.bounds;
    dispatch_async(self.camera, ^{
      [session startRunning];
    });
}
- (void)viewDidLayoutSubviews {
    [super viewDidLayoutSubviews];
    self.preview.frame = self.view.bounds;
}
- (void)complete:(NSString *)value {
    if (self.ended)
        return;
    self.ended = YES;
    AVCaptureSession *session = self.capture;
    dispatch_async(self.camera, ^{
      [session stopRunning];
    });
    [self dismissViewControllerAnimated:YES
                             completion:^{
                               self.finish(value);
                             }];
}
- (void)cancel {
    [self complete:nil];
}
- (void)enterCode {
    [InvitationScanner enterCodeFrom:self completion:^(NSString *code) {
      if (code) [self complete:code];
    }];
}
+ (void)enterCodeFrom:(UIViewController *)presenter completion:(void (^)(NSString *))completion {
    UIAlertController *form =
        [UIAlertController alertControllerWithTitle:@"Desktop pairing code"
                                            message:@"On your Mac, open Devices → Advanced · Tailscale. Choose Pair a phone, then Pair manually. Paste the invitation here."
                                     preferredStyle:UIAlertControllerStyleAlert];
    [form addTextFieldWithConfigurationHandler:^(UITextField *field) {
      field.accessibilityLabel = @"Pairing invitation";
      field.placeholder = @"Paste invitation";
      field.secureTextEntry = YES;
      field.autocorrectionType = UITextAutocorrectionTypeNo;
      field.autocapitalizationType = UITextAutocapitalizationTypeNone;
      field.smartQuotesType = UITextSmartQuotesTypeNo;
      field.smartDashesType = UITextSmartDashesTypeNo;
    }];
    __weak UIAlertController *weakForm = form;
    [form addAction:[UIAlertAction actionWithTitle:@"Cancel" style:UIAlertActionStyleCancel handler:^(UIAlertAction *a) {
      completion(nil);
    }]];
    UIAlertAction *pair = [UIAlertAction actionWithTitle:@"Pair" style:UIAlertActionStyleDefault handler:^(UIAlertAction *a) {
      NSString *code = weakForm.textFields.firstObject.text;
      weakForm.textFields.firstObject.text = @"";
      dispatch_async(dispatch_get_main_queue(), ^{
        completion(code);
      });
    }];
    pair.enabled = NO;
    [form addAction:pair];
    [form.textFields.firstObject addAction:[UIAction actionWithHandler:^(UIAction *action) {
      NSString *text = weakForm.textFields.firstObject.text;
      pair.enabled = [text stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet].length > 0;
    }] forControlEvents:UIControlEventEditingChanged];
    [presenter presentViewController:form animated:YES completion:nil];
}
- (void)captureOutput:(AVCaptureOutput *)output
    didOutputMetadataObjects:(NSArray<__kindof AVMetadataObject *> *)objects
              fromConnection:(AVCaptureConnection *)connection {
    if (self.presentedViewController)
        return;
    for (AVMetadataMachineReadableCodeObject *code in objects)
        if (code.stringValue.length) {
            [self complete:code.stringValue];
            return;
        }
}
@end
