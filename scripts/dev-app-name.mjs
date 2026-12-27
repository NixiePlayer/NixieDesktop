import { execFileSync } from "node:child_process";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// `pnpm dev` runs the stock Electron binary, and macOS takes the Dock label, the Cmd-Tab entry, and
// the app menu title from that bundle, not from `app.setName`, so development showed "Electron" no
// matter what the main process asked for. Renaming the bundle and its two name keys is the only way
// to reach them. Packaged builds are unaffected: electron-builder downloads its own copy of Electron
// and names it from `build.productName`.

const root = join(import.meta.dirname, "..");
const dist = join(root, "node_modules", "electron", "dist");
const to = join(dist, "Nixie (Dev).app");
// `Nixie.app` is what this script called the bundle before, so an existing checkout is renamed too.
const from = ["Electron.app", "Nixie.app"].map((name) => join(dist, name)).find((path) => existsSync(path));

if (process.platform !== "darwin" || (!from && !existsSync(to))) process.exit(0);

if (from) renameSync(from, to);
// The executable inside keeps its own name, so only the bundle path moves.
writeFileSync(join(root, "node_modules", "electron", "path.txt"), "Nixie (Dev).app/Contents/MacOS/Electron");

const plist = join(to, "Contents", "Info.plist");
// The file name and the two name keys all carry the channel, so a development window is never mistaken
// for the installed app beside it. They have to agree: macOS ignores `CFBundleDisplayName` when it
// differs from the bundle's file name, and the Dock then shows the file name instead.
for (const key of ["CFBundleName", "CFBundleDisplayName"]) {
	execFileSync("plutil", ["-replace", key, "-string", "Nixie (Dev)", plist]);
}
// `app.dock.setIcon` reaches the Dock and nothing else: every other place macOS draws an app, the
// notification's leading icon included, reads the bundle's own icon file, which is Electron's. The
// blue development mark is written over it here. `sips` refuses to write an icns at 1024, so it is
// resampled to 512 on the way, which is far more than anything drawing it asks for.
execFileSync("sips", [
	"-s",
	"format",
	"icns",
	"-Z",
	"512",
	join(root, "build", "icon-dev.png"),
	"--out",
	join(to, "Contents", "Resources", "electron.icns"),
]);
// Editing that plist breaks the seal on the ad-hoc signature Electron ships with, and an app whose
// signature does not validate is refused by UNUserNotificationCenter: every notification comes back
// as UNErrorDomain 1 and macOS never asks for permission, since it will not register the app at all.
// Signing it again ad-hoc is what makes development match a packaged build here.
execFileSync("codesign", ["--force", "--deep", "--sign", "-", to]);
// Launch Services caches bundle metadata by path, and it ignores a plist edit until the bundle's own
// timestamp moves.
execFileSync("touch", [to]);
