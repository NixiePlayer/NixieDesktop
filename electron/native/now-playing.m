#import <MediaPlayer/MediaPlayer.h>
#import <objc/runtime.h>
#include <node_api.h>

// Chromium fills one mutable dictionary and hands it to MPNowPlayingInfoCenter again after every
// field, the title first. macOS publishes the first of those at once and holds the rest back for
// about half a second, so Control Center reads a title with no artist and no cover, or one over
// the previous track's. The cover is written about a millisecond after the text, once it is decoded.
// Loading this addon makes the writes of one short moment a single publish. Main thread only, which
// is where Chromium writes.
static void (*publish)(id, SEL, NSDictionary *);
static NSDictionary *pending;
static NSString *track;
static unsigned long turn;

static void setNowPlayingInfo(MPNowPlayingInfoCenter *center, SEL selector, NSDictionary *info) {
  // Clearing must not wait: Chromium reads the property back straight after to decide whether a
  // position update may still publish.
  if (!info) {
    pending = nil;
    track = nil;
    turn++;
    publish(center, selector, nil);
    return;
  }
  // Chromium also publishes the blank entry it starts from, which the widget shows as the
  // application's name for the half second the first track is then held back.
  if (![info[MPMediaItemPropertyTitle] length]) return;
  NSString *named = [NSString stringWithFormat:@"%@\n%@\n%@", info[MPMediaItemPropertyTitle],
    info[MPMediaItemPropertyArtist], info[MPMediaItemPropertyAlbumTitle]];
  // Another track starts the wait again, or one named just before it ends goes out ahead of its cover.
  bool scheduled = pending != nil && [named isEqualToString:track];
  track = named;
  // Kept by reference: it is the dictionary Chromium goes on filling, so the publish below reads
  // every field written after this one.
  pending = info;
  if (scheduled) return;
  unsigned long mine = ++turn;
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 50 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
    if (mine != turn) return;
    NSDictionary *entry = pending;
    pending = nil;
    publish(center, selector, entry);
  });
}

static napi_value init(napi_env env, napi_value exports) {
  Method method = class_getInstanceMethod([MPNowPlayingInfoCenter class], @selector(setNowPlayingInfo:));
  if (!method) return exports;
  publish = (void (*)(id, SEL, NSDictionary *))method_setImplementation(method, (IMP)setNowPlayingInfo);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
