#import "WorkspaceConnection.h"
#import <math.h>

@interface WorkspaceConnection ()
@property (nonatomic, strong) NSURL *origin;
@property (nonatomic, copy) NSString *token;
@property (nonatomic, strong) NSURLSession *session;
@property (nonatomic) BOOL verified;
@end

static NSString *textField(NSDictionary *values, NSString *key) {
    id value = values[key];
    return [value isKindOfClass:NSString.class] ? value : nil;
}

static BOOL validIdentifier(NSString *value) {
    if (!value.length || value.length > 128) return NO;
    NSCharacterSet *allowed = [NSCharacterSet characterSetWithCharactersInString:
        @"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-"];
    return [value rangeOfCharacterFromSet:allowed.invertedSet].location == NSNotFound;
}

@implementation WorkspaceConnection

+ (NSURL *)originFromString:(NSString *)input {
    NSString *trimmed = [input stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    NSURLComponents *parts = [NSURLComponents componentsWithString:trimmed];
    if (![parts.scheme.lowercaseString isEqual:@"https"] || !parts.host.length ||
        parts.user != nil || parts.password != nil || parts.query != nil || parts.fragment != nil ||
        (parts.path.length && ![parts.path isEqual:@"/"]) ||
        (parts.port && (parts.port.integerValue < 1 || parts.port.integerValue > 65535))) return nil;
    parts.path = @"";
    return parts.URL;
}

- (NSDictionary *)status {
    return @{@"mode": @"https", @"connected": @(self.verified), @"host": self.verified ? self.origin.absoluteString : @"",
             @"canFind": @YES, @"canEnterCode": @YES};
}

- (void)disconnect {
    [self.session invalidateAndCancel];
    self.session = nil;
    self.token = nil;
    self.origin = nil;
    self.verified = NO;
}

- (void)connectTo:(NSURL *)origin token:(NSString *)token reply:(OHReply)reply {
    NSString *clean = [token stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if (!origin || ![[self.class originFromString:origin.absoluteString] isEqual:origin] ||
        !clean.length || [clean rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location != NSNotFound) {
        reply(nil, @"Enter an HTTPS workspace address and its operator token.");
        return;
    }
    [self disconnect];
    NSURLSessionConfiguration *configuration = NSURLSessionConfiguration.ephemeralSessionConfiguration;
    configuration.URLCache = nil;
    configuration.URLCredentialStorage = nil;
    configuration.HTTPCookieStorage = nil;
    configuration.HTTPShouldSetCookies = NO;
    configuration.requestCachePolicy = NSURLRequestReloadIgnoringLocalCacheData;
    configuration.timeoutIntervalForRequest = 18;
    configuration.timeoutIntervalForResource = 30;
    self.session = [NSURLSession sessionWithConfiguration:configuration delegate:self delegateQueue:NSOperationQueue.mainQueue];
    self.origin = origin;
    self.token = clean;
    NSURLSession *candidate = self.session;
    [self requestPath:@"/v1/agents" body:nil reply:^(id result, NSString *error) {
        if (candidate != self.session) { reply(nil, @"Connection changed."); return; }
        if (error || ![result[@"agents"] isKindOfClass:NSArray.class]) {
            [self disconnect];
            reply(nil, error ?: @"This address did not return an Open Harness workspace.");
            return;
        }
        self.verified = YES;
        reply(self.status, nil);
    }];
}

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task
 willPerformHTTPRedirection:(NSHTTPURLResponse *)response newRequest:(NSURLRequest *)request
 completionHandler:(void (^)(NSURLRequest *))completionHandler {
    // A coordinator token belongs only to the exact origin the operator entered.
    completionHandler(nil);
}

- (void)requestPath:(NSString *)path body:(NSDictionary *)body reply:(OHReply)reply {
    NSURLSession *session = self.session;
    NSURL *url = [NSURL URLWithString:path relativeToURL:self.origin].absoluteURL;
    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:url];
    [request setValue:[@"Bearer " stringByAppendingString:self.token] forHTTPHeaderField:@"Authorization"];
    [request setValue:@"application/json" forHTTPHeaderField:@"Accept"];
    if (body) {
        request.HTTPMethod = @"POST";
        request.HTTPBody = [NSJSONSerialization dataWithJSONObject:body options:0 error:nil];
        [request setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
    }
    [[session dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *networkError) {
        if (session != self.session) { reply(nil, body ? @"Connection changed before delivery was confirmed. Check Chats before retrying." : @"Connection changed."); return; }
        NSInteger status = [(NSHTTPURLResponse *)response statusCode];
        if (networkError) {
            reply(nil, body ? @"Delivery could not be confirmed. Check Chats before trying again." : @"Could not reach the coordinator. Check HTTPS, your network, and your VPN.");
            return;
        }
        if (status >= 300 && status < 400) { reply(nil, @"Use the coordinator’s direct HTTPS address. It returned a redirect."); return; }
        if (status == 401 || status == 403) { reply(nil, @"Access denied. Check the operator token and remote-access settings."); return; }
        NSDictionary *json = data.length ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
        if (![json isKindOfClass:NSDictionary.class]) json = nil;
        if (status < 200 || status >= 300) {
            NSString *reason = textField(json, @"error");
            reply(nil, reason.length ? reason : [NSString stringWithFormat:@"Coordinator returned HTTP %ld.", (long)status]);
            return;
        }
        if (!json) { reply(nil, @"The coordinator returned an unreadable response."); return; }
        reply(json, nil);
    }] resume];
}

- (void)perform:(NSDictionary *)message reply:(OHReply)reply {
    if (!self.verified) { reply(nil, @"Connect to your workspace first."); return; }
    NSString *action = textField(message, @"action");
    if ([action isEqual:@"agents"]) {
        [self requestPath:@"/v1/agents" body:nil reply:^(id result, NSString *error) {
            if (error || ![result[@"agents"] isKindOfClass:NSArray.class]) {
                reply(nil, error ?: @"Could not read the agent list."); return;
            }
            NSMutableArray *list = [NSMutableArray array];
            for (id agent in result[@"agents"]) {
                if (![agent isKindOfClass:NSDictionary.class] || !textField(agent, @"id")) continue;
                id profile = agent[@"profile"];
                NSString *harness = [profile isKindOfClass:NSDictionary.class] ? textField(profile, @"harness") : nil;
                [list addObject:@{@"id":agent[@"id"], @"name":textField(agent, @"name") ?: agent[@"id"],
                                  @"role":textField(agent, @"role") ?: @"", @"profile":@{@"harness":harness ?: @""}}];
            }
            reply(@{@"agents":list}, nil);
        }];
        return;
    }
    if ([action isEqual:@"runs"]) { [self requestPath:@"/v1/runs" body:nil reply:reply]; return; }
    if ([action isEqual:@"create"]) {
        NSString *agent = textField(message, @"agentId"), *prompt = textField(message, @"prompt");
        if (!agent.length || !prompt.length) { reply(nil, @"Select an agent and enter a task."); return; }
        NSMutableDictionary *body = [@{@"agentId":agent, @"prompt":prompt} mutableCopy];
        if (message[@"replyToRunId"]) {
            NSString *previous = textField(message, @"replyToRunId");
            if (!validIdentifier(previous)) { reply(nil, @"Invalid reply target."); return; }
            body[@"replyToRunId"] = previous;
        }
        [self requestPath:@"/v1/runs" body:body reply:reply];
        return;
    }

    NSString *runID = textField(message, @"id");
    if (!validIdentifier(runID)) { reply(nil, @"Invalid run ID."); return; }
    NSString *base = [@"/v1/runs/" stringByAppendingString:runID];
    if ([action isEqual:@"events"]) {
        NSNumber *after = message[@"after"] ?: @0;
        if (![after isKindOfClass:NSNumber.class] || !isfinite(after.doubleValue) || after.doubleValue < 0 ||
            after.doubleValue > 9007199254740991.0 || after.doubleValue != floor(after.doubleValue)) {
            reply(nil, @"Invalid event cursor."); return;
        }
        NSString *path = [base stringByAppendingFormat:@"/events?conversation=true&after=%lld", after.longLongValue];
        [self requestPath:path body:nil reply:reply];
    } else if ([action isEqual:@"steer"] && textField(message, @"text").length) {
        [self requestPath:[base stringByAppendingString:@"/steer"] body:@{@"text":message[@"text"]} reply:reply];
    } else if ([action isEqual:@"approval"] && validIdentifier(textField(message, @"approvalId")) &&
               [@[@"once", @"deny"] containsObject:textField(message, @"decision") ?: @""]) {
        [self requestPath:[base stringByAppendingString:@"/approval"]
                     body:@{@"decision":message[@"decision"], @"approvalId":message[@"approvalId"]} reply:reply];
    } else { reply(nil, @"Unsupported run action."); }
}
@end
