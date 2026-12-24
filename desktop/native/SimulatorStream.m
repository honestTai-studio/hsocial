// Live picture and input of one booted iOS simulator.
//   simulator-stream <developer dir> <udid>
// CoreSimulator hands over the screen's own surface and calls back whenever it changes, so nothing
// is polled and Simulator.app may stay closed. Touches go in the way Simulator.app sends them.
// These are Xcode's private frameworks: every lookup is checked, and the bridge falls back to
// `simctl io screenshot` when this program reports an error.
//
// stdin:  one JSON command per line.   stdout: [u32 length][u8 type][payload]
//   type 1: [u32 seq][JPEG]   type 2: JSON
#import <CoreMedia/CoreMedia.h>
#import <Foundation/Foundation.h>
#import <IOSurface/IOSurface.h>
#import <VideoToolbox/VideoToolbox.h>
#import <dlfcn.h>
#import <objc/message.h>

@protocol SimScreenCalls
- (id)descriptor;
- (id)framebufferSurface;
- (void)registerScreenCallbacksWithUUID:(NSUUID *)uuid callbackQueue:(dispatch_queue_t)queue frameCallback:(void (^)(void))frame
                 surfacesChangedCallback:(void (^)(id, id))surfaces propertiesChangedCallback:(void (^)(id))properties;
- (void)registerCallbackWithUUID:(NSUUID *)uuid ioSurfacesChangeCallback:(void (^)(id, id))callback;
- (void)registerCallbackWithUUID:(NSUUID *)uuid damageRectanglesCallback:(void (^)(NSArray *))callback;
- (id)initWithDevice:(id)device error:(NSError **)error;
- (void)sendWithMessage:(void *)message freeWhenDone:(BOOL)free completionQueue:(dispatch_queue_t)queue completion:(void (^)(NSError *))completion;
@end

typedef void *(*MouseMessage)(CGPoint *, CGPoint *, int, int, CGFloat, CGFloat, int);
typedef void *(*KeyMessage)(int usage, int operation);
typedef void *(*HidMessage)(int target, int page, int usage, int operation);
enum { TouchScreen = 0x32, HardwareButtons = 0x33, Down = 1, Up = 2, Dragged = 6 };

static dispatch_queue_t queue;
static id screen, hid;
static IOSurfaceRef surface;
static MouseMessage mouseMessage;
static KeyMessage keyMessage;
static HidMessage hidMessage;
static BOOL viewing, dirty, encoding, touching;
static CGPoint lastTouch;
static int waiting, maxHeight = 1600;
static uint32_t seq;
static VTPixelTransferSessionRef transfer;
static VTCompressionSessionRef encoder;
static CVPixelBufferPoolRef pool;
static int outWidth, outHeight;

static void writeAll(const void *bytes, size_t length) {
  const char *p = bytes;
  while (length) {
    ssize_t n = write(STDOUT_FILENO, p, length);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) exit(0);
    p += n;
    length -= n;
  }
}
static void emit(uint8_t type, NSData *head, NSData *body) {
  uint32_t length = htonl((uint32_t)(1 + head.length + body.length));
  writeAll(&length, 4);
  writeAll(&type, 1);
  writeAll(head.bytes, head.length);
  if (body.length) writeAll(body.bytes, body.length);
}
static NSData *json(NSDictionary *value) { return [NSJSONSerialization dataWithJSONObject:value options:0 error:nil]; }
static void say(NSDictionary *value) { emit(2, json(value), nil); }
static void fail(NSString *message) {
  say(@{@"type": @"error", @"message": message});
  exit(1);
}
static NSData *number(uint32_t value) {
  value = htonl(value);
  return [NSData dataWithBytes:&value length:4];
}

// ---- Picture

static void pump(void);

static void closeEncoder(void) {
  if (encoder) { VTCompressionSessionInvalidate(encoder); CFRelease(encoder); encoder = NULL; }
  if (pool) { CVPixelBufferPoolRelease(pool); pool = NULL; }
}

static BOOL openEncoder(int width, int height) {
  if (encoder && width == outWidth && height == outHeight) return YES;
  closeEncoder();
  outWidth = width;
  outHeight = height;
  NSDictionary *attributes = @{
    (id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_420YpCbCr8BiPlanarFullRange),
    (id)kCVPixelBufferWidthKey: @(width), (id)kCVPixelBufferHeightKey: @(height), (id)kCVPixelBufferIOSurfacePropertiesKey: @{},
  };
  if (CVPixelBufferPoolCreate(NULL, NULL, (__bridge CFDictionaryRef)attributes, &pool)) return NO;
  if (VTCompressionSessionCreate(NULL, width, height, kCMVideoCodecType_JPEG, NULL, NULL, NULL, NULL, NULL, &encoder)) return NO;
  VTSessionSetProperty(encoder, kVTCompressionPropertyKey_Quality, (__bridge CFNumberRef)@0.8);
  VTSessionSetProperty(encoder, kVTCompressionPropertyKey_RealTime, kCFBooleanTrue);
  return YES;
}

static void pump(void) {
  if (!viewing || !dirty || encoding || waiting >= 2 || !surface) return;
  dirty = NO;
  size_t width = IOSurfaceGetWidth(surface), height = IOSurfaceGetHeight(surface);
  double scale = MIN(1.0, (double)maxHeight / MAX(width, height));
  if (!openEncoder((int)(width * scale / 2) * 2, (int)(height * scale / 2) * 2)) fail(@"无法创建画面编码器");
  CVPixelBufferRef source = NULL, scaled = NULL;
  CVPixelBufferCreateWithIOSurface(NULL, surface, NULL, &source);
  CVPixelBufferPoolCreatePixelBuffer(NULL, pool, &scaled);
  OSStatus status = source && scaled ? VTPixelTransferSessionTransferImage(transfer, source, scaled) : -1;
  if (!status) {
    encoding = YES;
    status = VTCompressionSessionEncodeFrameWithOutputHandler(encoder, scaled, CMTimeMake(seq, 60), kCMTimeInvalid, NULL, NULL,
      ^(OSStatus result, VTEncodeInfoFlags flags, CMSampleBufferRef sample) {
        NSMutableData *picture = nil;
        CMBlockBufferRef block = !result && sample ? CMSampleBufferGetDataBuffer(sample) : NULL;
        if (block) {
          picture = [NSMutableData dataWithLength:CMBlockBufferGetDataLength(block)];
          CMBlockBufferCopyDataBytes(block, 0, picture.length, picture.mutableBytes);
        }
        dispatch_async(queue, ^{
          encoding = NO;
          if (picture) {
            waiting++;
            emit(1, number(++seq), picture);
          }
          pump();
        });
      });
    if (status) encoding = NO;
  }
  if (source) CFRelease(source);
  if (scaled) CFRelease(scaled);
}

static void useSurface(id next) {
  if (!next) return;
  IOSurfaceRef value = (__bridge IOSurfaceRef)next;
  if (value != surface) {
    CFRetain(value);
    if (surface) CFRelease(surface);
    surface = value;
  }
  dirty = YES;
  pump();
}
static void changed(void) {
  dirty = YES;
  pump();
}

/** The main screen. While a device starts, its screen exists before its surface does. */
static BOOL attach(id device) {
  id io = ((id(*)(id, SEL))objc_msgSend)(device, NSSelectorFromString(@"io"));
  NSArray *ports = ((id(*)(id, SEL))objc_msgSend)(io, NSSelectorFromString(@"ioPorts"));
  id best = nil, bestSurface = nil;
  size_t bestArea = 0;
  for (id port in ports) {
    if (![port respondsToSelector:@selector(descriptor)]) continue;
    id candidate = [port descriptor];
    if (![candidate respondsToSelector:@selector(framebufferSurface)]) continue;
    id shown = [candidate framebufferSurface];
    size_t area = shown ? IOSurfaceGetWidth((__bridge IOSurfaceRef)shown) * IOSurfaceGetHeight((__bridge IOSurfaceRef)shown) : 0;
    if (area > bestArea) { best = candidate; bestSurface = shown; bestArea = area; }
  }
  if (!best) return NO;
  screen = best;
  NSUUID *uuid = [NSUUID UUID];
  if ([best respondsToSelector:@selector(registerScreenCallbacksWithUUID:callbackQueue:frameCallback:surfacesChangedCallback:propertiesChangedCallback:)]) {
    [best registerScreenCallbacksWithUUID:uuid callbackQueue:queue frameCallback:^{ changed(); }
                  surfacesChangedCallback:^(id plain, id masked) { useSurface(plain ?: masked); } propertiesChangedCallback:^(id properties) {}];
  } else if ([best respondsToSelector:@selector(registerCallbackWithUUID:damageRectanglesCallback:)]) {
    [best registerCallbackWithUUID:uuid ioSurfacesChangeCallback:^(id plain, id masked) { dispatch_async(queue, ^{ useSurface(plain ?: masked); }); }];
    [best registerCallbackWithUUID:uuid damageRectanglesCallback:^(NSArray *rects) { dispatch_async(queue, ^{ changed(); }); }];
  } else return NO;
  useSurface(bestSurface);
  return YES;
}

// ---- Input

static void sendMessage(void *message) {
  if (message) [hid sendWithMessage:message freeWhenDone:YES completionQueue:nil completion:nil];
}
static void touch(int type, double x, double y) {
  if (type != Down && !touching) return;
  touching = type != Up;
  lastTouch = CGPointMake(MIN(MAX(x, 0), 1), MIN(MAX(y, 0), 1));
  CGPoint point = lastTouch;
  // Moves closer together than a frame come back empty, which is fine: the next one carries on.
  sendMessage(mouseMessage(&point, NULL, TouchScreen, type, 1, 1, 0));
}
static void key(int usage, BOOL down) { sendMessage(keyMessage(usage, down ? 1 : 2)); }
static void after(double seconds, dispatch_block_t block) { dispatch_after(dispatch_time(DISPATCH_TIME_NOW, seconds * NSEC_PER_SEC), queue, block); }
static void done(NSNumber *ident) { if (ident) say(@{@"type": @"reply", @"id": ident}); }

static void keys(NSArray *list, NSUInteger index, NSNumber *ident) {
  if (index >= list.count) { done(ident); return; }
  NSArray *combo = list[index];
  for (NSNumber *usage in combo) key(usage.intValue, YES);
  after(0.012, ^{
    for (NSNumber *usage in combo.reverseObjectEnumerator) key(usage.intValue, NO);
    after(0.012, ^{ keys(list, index + 1, ident); });
  });
}

static void handle(NSDictionary *o) {
  NSString *op = o[@"op"];
  NSNumber *ident = [o[@"id"] isKindOfClass:NSNumber.class] ? o[@"id"] : nil;
  double x = [o[@"x"] doubleValue], y = [o[@"y"] doubleValue];
  if ([op isEqual:@"ack"]) { waiting = MAX(0, waiting - 1); pump(); }
  else if ([op isEqual:@"view"]) {
    viewing = [o[@"on"] boolValue];
    if ([o[@"height"] intValue] > 0) maxHeight = MIN(MAX([o[@"height"] intValue], 320), 2800);
    waiting = 0;
    dirty = YES;
    if (!viewing && !encoding) closeEncoder();
    pump();
  }
  else if ([op isEqual:@"down"]) touch(Down, x, y);
  else if ([op isEqual:@"move"]) touch(Dragged, x, y);
  else if ([op isEqual:@"up"]) touch(Up, x, y);
  else if ([op isEqual:@"key"]) key([o[@"usage"] intValue], [o[@"down"] boolValue]);
  else if ([op isEqual:@"keys"]) keys(o[@"list"], 0, ident);
  else if ([op isEqual:@"home"] || [op isEqual:@"lock"]) {
    int usage = [op isEqual:@"home"] ? 0x40 : 0x30;
    sendMessage(hidMessage(HardwareButtons, 0x0c, usage, 1));
    after(0.08, ^{ sendMessage(hidMessage(HardwareButtons, 0x0c, usage, 2)); done(ident); });
  }
}

int main(int argc, char **argv) {
  @autoreleasepool {
    signal(SIGPIPE, SIG_IGN);
    if (argc < 3) return 2;
    NSString *developer = @(argv[1]), *udid = @(argv[2]);
    queue = dispatch_queue_create("simulator", dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INTERACTIVE, 0));
    dispatch_sync(queue, ^{
      @try {
        NSError *error = nil;
        dlopen("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator", RTLD_NOW);
        void *kit = NULL;
        // It moved between Xcode versions.
        for (NSString *place in @[@"../SharedFrameworks", @"Library/PrivateFrameworks"]) {
          NSString *path = [[developer stringByAppendingPathComponent:place] stringByAppendingPathComponent:@"SimulatorKit.framework/SimulatorKit"];
          if (!kit) kit = dlopen(path.stringByStandardizingPath.fileSystemRepresentation, RTLD_NOW);
        }
        SEL shared = NSSelectorFromString(@"sharedServiceContextForDeveloperDir:error:");
        Class service = NSClassFromString(@"SimServiceContext");
        if (![service respondsToSelector:shared]) fail(@"未找到 CoreSimulator");
        id context = ((id(*)(id, SEL, id, NSError **))objc_msgSend)(service, shared, developer, &error);
        id set = context ? ((id(*)(id, SEL, NSError **))objc_msgSend)(context, NSSelectorFromString(@"defaultDeviceSetWithError:"), &error) : nil;
        id device = nil;
        for (id each in [set valueForKey:@"devices"]) if ([[[each valueForKey:@"UDID"] UUIDString] isEqual:udid.uppercaseString]) device = each;
        if (!device) fail(@"未找到该模拟器");
        if (!attach(device)) fail(@"模拟器画面还没有准备好");
        if (VTPixelTransferSessionCreate(NULL, &transfer)) fail(@"无法缩放模拟器画面");
        VTSessionSetProperty(transfer, kVTPixelTransferPropertyKey_ScalingMode, kVTScalingMode_Normal);
        // JPEG is always BT.601.
        VTSessionSetProperty(transfer, kVTPixelTransferPropertyKey_DestinationYCbCrMatrix, kCVImageBufferYCbCrMatrix_ITU_R_601_4);

        Class client = NSClassFromString(@"_TtC12SimulatorKit24SimDeviceLegacyHIDClient");
        if (kit) {
          mouseMessage = (MouseMessage)dlsym(kit, "IndigoHIDMessageForMouseNSEvent");
          keyMessage = (KeyMessage)dlsym(kit, "IndigoHIDMessageForKeyboardArbitrary");
          hidMessage = (HidMessage)dlsym(kit, "IndigoHIDMessageForHIDArbitrary");
        }
        if ([client instancesRespondToSelector:@selector(initWithDevice:error:)] && mouseMessage && keyMessage && hidMessage) {
          hid = [(id<SimScreenCalls>)[client alloc] initWithDevice:device error:&error];
        }
        say(@{@"type": @"ready", @"input": hid ? @YES : @NO, @"width": @(IOSurfaceGetWidth(surface)), @"height": @(IOSurfaceGetHeight(surface))});
      } @catch (NSException *problem) {
        fail([NSString stringWithFormat:@"此 Xcode 版本的模拟器接口不兼容：%@", problem.reason]);
      }
    });
    [NSThread detachNewThreadWithBlock:^{
      char *line = NULL;
      size_t capacity = 0;
      ssize_t length;
      while ((length = getline(&line, &capacity, stdin)) > 0) {
        @autoreleasepool {
          NSDictionary *o = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:line length:length] options:0 error:nil];
          if (![o isKindOfClass:NSDictionary.class]) continue;
          dispatch_async(queue, ^{
            BOOL input = ![@[@"ack", @"view"] containsObject:o[@"op"] ?: @""];
            if (input && !hid) { if (o[@"id"]) say(@{@"type": @"reply", @"id": o[@"id"], @"error": @"此 Xcode 版本不支持在这里操作模拟器"}); return; }
            @try { handle(o); } @catch (NSException *problem) {
              if (o[@"id"]) say(@{@"type": @"reply", @"id": o[@"id"], @"error": problem.reason ?: @"操作失败"});
            }
          });
        }
      }
      // The app is gone. A finger left on the screen would stay there.
      dispatch_sync(queue, ^{ if (touching) touch(Up, lastTouch.x, lastTouch.y); });
      usleep(50000);
      exit(0);
    }];
    dispatch_main();
  }
}
