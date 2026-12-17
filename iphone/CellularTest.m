#import "CellularTest.h"
#import <Network/Network.h>

@interface CellularTest ()
@property(atomic, readwrite) BOOL verified;
@end

static nw_parameters_t tcp(void) {
    return nw_parameters_create_secure_tcp(NW_PARAMETERS_DISABLE_PROTOCOL, NW_PARAMETERS_DEFAULT_CONFIGURATION);
}
static void closePair(nw_connection_t a, nw_connection_t b) {
    nw_connection_cancel(a);
    nw_connection_cancel(b);
}
static void pump(nw_connection_t from, nw_connection_t to) {
    nw_connection_receive(
        from, 1, 65536, ^(dispatch_data_t data, nw_content_context_t ctx, bool end, nw_error_t error) {
            if (error || !data) {
                closePair(from, to);
                return;
            }
            nw_connection_send(to, data, NW_CONNECTION_DEFAULT_MESSAGE_CONTEXT, true, ^(nw_error_t err) {
                if (err || end)
                    closePair(from, to);
                else
                    pump(from, to);
            });
        });
}
static void dial(nw_connection_t local, NSString *host, dispatch_queue_t queue, CellularTest *test) {
    __weak CellularTest *weakTest = test;
    nw_parameters_t params = tcp();
    nw_parameters_set_required_interface_type(params, nw_interface_type_cellular);
    nw_connection_t remote = nw_connection_create(nw_endpoint_create_host(host.UTF8String, "443"), params);
    nw_connection_set_queue(remote, queue);
    __block BOOL ready = NO;
    nw_connection_set_state_changed_handler(remote, ^(nw_connection_state_t state, nw_error_t err) {
        if (state == nw_connection_state_failed || state == nw_connection_state_cancelled) {
            nw_connection_cancel(local);
            if (state == nw_connection_state_failed)
                nw_connection_cancel(remote);
        } else if (state == nw_connection_state_ready && !ready) {
            nw_path_t path = nw_connection_copy_current_path(remote);
            if (!path || !nw_path_uses_interface_type(path, nw_interface_type_cellular) ||
                nw_path_uses_interface_type(path, nw_interface_type_wifi)) {
                closePair(local, remote);
                return;
            }
            ready = YES;
            weakTest.verified = YES;
            static const char ok[] = "HTTP/1.1 200 Connection Established\r\n\r\n";
            dispatch_data_t response =
                dispatch_data_create(ok, sizeof(ok) - 1, queue, DISPATCH_DATA_DESTRUCTOR_DEFAULT);
            nw_connection_send(local, response, NW_CONNECTION_DEFAULT_MESSAGE_CONTEXT, true, ^(nw_error_t error) {
                if (error) {
                    closePair(local, remote);
                    return;
                }
                pump(local, remote);
                pump(remote, local);
            });
        }
    });
    nw_connection_start(remote);
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 7 * NSEC_PER_SEC), queue, ^{
        if (!ready)
            closePair(local, remote);
    });
}
static void handshake(nw_connection_t local, NSString *host, NSString *auth, dispatch_queue_t queue,
                      NSMutableData *buffer, CellularTest *test) {
    __weak CellularTest *weakTest = test;
    nw_connection_receive(
        local, 1, 2048, ^(dispatch_data_t data, nw_content_context_t ctx, bool end, nw_error_t err) {
            if (err || end || !data) {
                nw_connection_cancel(local);
                return;
            }
            [buffer appendData:(NSData *)data];
            NSString *header = [[NSString alloc] initWithData:buffer encoding:NSASCIIStringEncoding];
            if (!header || buffer.length > 2048) {
                nw_connection_cancel(local);
                return;
            }
            if (![header hasSuffix:@"\r\n\r\n"]) {
                handshake(local, host, auth, queue, buffer, weakTest);
                return;
            }
            NSArray *lines = [header componentsSeparatedByString:@"\r\n"];
            NSString *request = [NSString stringWithFormat:@"CONNECT %@:443 HTTP/1.1", host];
            if (![lines.firstObject isEqual:request] || ![lines containsObject:auth]) {
                nw_connection_cancel(local);
                return;
            }
            dial(local, host, queue, weakTest);
        });
}
@implementation CellularTest {
    nw_listener_t _listener;
    dispatch_queue_t _queue;
    NSMutableSet *_active;
}
- (instancetype)initWithRelay:(NSString *)relay {
    if (!(self = [super init]))
        return nil;
    NSURL *url = [NSURL URLWithString:relay];
    if (![url.scheme isEqual:@"https"] || !url.host.length)
        return nil;
    // The Rust client independently restricts the relay to the built-in relay map.
    NSString *host = url.host;
    _queue = dispatch_queue_create("org.openharness.cellular-test", DISPATCH_QUEUE_SERIAL);
    _active = [NSMutableSet set];
    _nonce = [NSUUID.UUID.UUIDString stringByReplacingOccurrencesOfString:@"-" withString:@""];
    NSData *key = [[_nonce stringByAppendingString:@":"] dataUsingEncoding:NSASCIIStringEncoding];
    NSString *auth =
        [@"proxy-authorization: Basic " stringByAppendingString:[key base64EncodedStringWithOptions:0]];
    nw_parameters_t params = tcp();
    nw_parameters_set_local_endpoint(params, nw_endpoint_create_host("127.0.0.1", "0"));
    _listener = nw_listener_create(params);
    if (!_listener)
        return nil;
    nw_listener_set_queue(_listener, _queue);
    dispatch_semaphore_t started = dispatch_semaphore_create(0);
    nw_listener_set_state_changed_handler(_listener, ^(nw_listener_state_t state, nw_error_t error) {
        if (state == nw_listener_state_ready || state == nw_listener_state_failed)
            dispatch_semaphore_signal(started);
    });
    NSMutableSet *active = _active;
    dispatch_queue_t queue = _queue;
    __weak CellularTest *weakTest = self;
    nw_listener_set_new_connection_handler(_listener, ^(nw_connection_t client) {
        if (active.count >= 3) {
            nw_connection_cancel(client);
            return;
        }
        [active addObject:client];
        nw_connection_set_queue(client, queue);
        nw_connection_set_state_changed_handler(client, ^(nw_connection_state_t state, nw_error_t err) {
            if (state == nw_connection_state_failed)
                nw_connection_cancel(client);
            if (state == nw_connection_state_cancelled)
                [active removeObject:client];
        });
        nw_connection_start(client);
        NSMutableData *request = [NSMutableData data];
        handshake(client, host, auth, queue, request, weakTest);
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC), queue, ^{
            if (![[[NSString alloc] initWithData:request encoding:NSASCIIStringEncoding] hasSuffix:@"\r\n\r\n"])
                nw_connection_cancel(client);
        });
    });
    nw_listener_start(_listener);
    if (dispatch_semaphore_wait(started, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC)))
        return nil;
    _port = nw_listener_get_port(_listener);
    return _port ? self : nil;
}
- (void)dealloc {
    if (!_listener)
        return;
    nw_listener_cancel(_listener);
    NSMutableSet *active = _active;
    dispatch_async(_queue, ^{
        for (nw_connection_t client in active)
            nw_connection_cancel(client);
    });
}
@end
