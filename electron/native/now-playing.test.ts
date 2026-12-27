import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";

// Stands where macOS would be: it records what is published and forwards nothing, so the test never
// takes the Now Playing entry away from whatever the developer is listening to. `set` pushes one
// shared mutable dictionary the way Chromium does, which is what makes a late copy matter.
const probe = `
#import <MediaPlayer/MediaPlayer.h>
#import <objc/runtime.h>
#include <node_api.h>
static NSMutableArray<NSString *> *published;
static NSMutableDictionary *entry;
static void record(id self, SEL selector, NSDictionary *info) {
  [published addObject:info ? [NSString stringWithFormat:@"%@|%@|%@", info[MPMediaItemPropertyTitle],
    info[MPMediaItemPropertyArtist], info[MPMediaItemPropertyAlbumTitle]] : @"nil"];
}
static NSString *text(napi_env env, napi_value value) {
  char bytes[64];
  napi_get_value_string_utf8(env, value, bytes, sizeof bytes, NULL);
  return @(bytes);
}
static napi_value set(napi_env env, napi_callback_info info) {
  size_t count = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &count, args, NULL, NULL);
  entry[text(env, args[0])] = text(env, args[1]);
  [MPNowPlayingInfoCenter defaultCenter].nowPlayingInfo = entry;
  return NULL;
}
static napi_value clear(napi_env env, napi_callback_info info) {
  for (NSString *key in entry.allKeys) entry[key] = @"";
  [MPNowPlayingInfoCenter defaultCenter].nowPlayingInfo = nil;
  return NULL;
}
static napi_value take(napi_env env, napi_callback_info info) {
  napi_value result;
  napi_create_string_utf8(env, [published componentsJoinedByString:@" "].UTF8String, NAPI_AUTO_LENGTH, &result);
  [published removeAllObjects];
  return result;
}
static napi_value init(napi_env env, napi_value exports) {
  published = [NSMutableArray new];
  entry = [@{MPMediaItemPropertyTitle : @"", MPMediaItemPropertyArtist : @"", MPMediaItemPropertyAlbumTitle : @""} mutableCopy];
  method_setImplementation(class_getInstanceMethod([MPNowPlayingInfoCenter class], @selector(setNowPlayingInfo:)), (IMP)record);
  napi_property_descriptor functions[] = {
    {"set", NULL, set, NULL, NULL, NULL, napi_default, NULL},
    {"clear", NULL, clear, NULL, NULL, NULL, napi_default, NULL},
    {"take", NULL, take, NULL, NULL, NULL, napi_default, NULL},
  };
  napi_define_properties(env, exports, 3, functions);
  return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
`;

it.runIf(process.platform === "darwin")(
	"publishes a Now Playing entry whole, never a title ahead of its artist",
	() => {
		const directory = mkdtempSync(join(tmpdir(), "nixie-now-playing-test-"));
		try {
			writeFileSync(join(directory, "probe.m"), probe);
			// Built here rather than by `build-native.mjs`, whose output the scroll test rewrites and loads
			// from another worker at the same time.
			for (const [source, name] of [
				[join(directory, "probe.m"), "probe"],
				[join(import.meta.dirname, "now-playing.m"), "now-playing"],
			] as const) {
				execFileSync("xcrun", [
					"clang",
					"-bundle",
					"-undefined",
					"dynamic_lookup",
					"-fobjc-arc",
					"-DNAPI_VERSION=8",
					"-I",
					join(dirname(realpathSync(process.execPath)), "../include/node"),
					"-framework",
					"MediaPlayer",
					source,
					"-o",
					join(directory, `${name}.node`),
				]);
			}
			writeFileSync(
				join(directory, "package.json"),
				JSON.stringify({ name: "nixie-now-playing-test", main: "main.cjs" })
			);
			writeFileSync(
				join(directory, "main.cjs"),
				`
const { app } = require("electron");
const assert = require("node:assert/strict");
const probe = require("./probe.node");
require("./now-playing.node");
app.setPath("userData", ${JSON.stringify(join(directory, "profile"))});
const turn = () => new Promise(resolve => setTimeout(resolve, 150));
const track = (n) => { probe.set("title", "T" + n); probe.set("artist", "A" + n); probe.set("albumTitle", "L" + n); };
app.whenReady().then(async () => {
  probe.set("title", "");
  await turn();
  assert.equal(probe.take(), "", "an entry that names no song is not published");
  track(1);
  await turn();
  assert.equal(probe.take(), "T1|A1|L1", "one publish, whole");
  track(2);
  await turn();
  assert.equal(probe.take(), "T2|A2|L2", "never the new title over the old artist");
  probe.set("title", "T1");
  await new Promise(resolve => setTimeout(resolve, 5));
  track(1);
  await turn();
  assert.equal(probe.take(), "T1|A1|L1", "what lands a moment later, as a decoded cover does, is waited for");
  track(1);
  await new Promise(resolve => setTimeout(resolve, 35));
  track(2);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(probe.take(), "", "another track waits as long as the first one did");
  await turn();
  assert.equal(probe.take(), "T2|A2|L2", "and goes out alone");
  probe.clear();
  assert.equal(probe.take(), "nil", "clearing does not wait");
  track(3);
  probe.clear();
  await turn();
  assert.equal(probe.take(), "nil", "a write still waiting does not come back after a clear");
  console.log("Now Playing checks passed");
  app.quit();
}).catch(error => { console.error(error); app.exit(1); });
`
			);
			const env = { ...process.env };
			delete env.ELECTRON_RUN_AS_NODE;
			const run = spawnSync(createRequire(import.meta.url)("electron") as string, [directory], {
				env,
				encoding: "utf8",
				timeout: 10_000,
				killSignal: "SIGKILL",
			});
			expect(run.status, run.stdout + run.stderr).toBe(0);
			expect(run.stdout).toContain("Now Playing checks passed");
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
	20_000
);
