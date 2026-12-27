import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

if (process.platform === "darwin") {
	// Node-API is ABI-stable across Node and Electron. The Node distribution already
	// ships these headers; no node-gyp, Electron headers or runtime dependency is needed.
	const headers = join(dirname(realpathSync(process.execPath)), "../include/node");
	if (!existsSync(join(headers, "node_api.h"))) throw new Error("Install Node 26 with its include/node headers.");
	const root = join(import.meta.dirname, "..");
	mkdirSync(join(root, "dist-native"), { recursive: true });
	for (const [name, framework] of [
		["scroll-gesture", "AppKit"],
		["now-playing", "MediaPlayer"],
	]) {
		execFileSync(
			"xcrun",
			[
				"clang",
				"-bundle",
				"-undefined",
				"dynamic_lookup",
				"-fobjc-arc",
				"-fblocks",
				"-DNAPI_VERSION=8",
				"-mmacosx-version-min=12.0",
				"-arch",
				"arm64",
				"-arch",
				"x86_64",
				"-I",
				headers,
				"-framework",
				framework,
				join(root, `electron/native/${name}.m`),
				"-o",
				join(root, `dist-native/${name}.node`),
			],
			{ stdio: "inherit" }
		);
	}
}
