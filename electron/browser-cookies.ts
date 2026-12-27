import { execFile } from "node:child_process";
import { createDecipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { access, copyFile, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import type { BrowserAccount } from "../src/shared/contracts";
import type { SessionCookie } from "../src/shared/youtube-cookies";

const execFileAsync = promisify(execFile);

/**
 * Google refuses to sign in from an embedded browser, so the account has to come from a real one.
 * Every Chromium fork keeps the same cookie store in the same shape, so a browser is a row of names:
 * where it puts its user data on each of the three platforms, and what it calls its own key in the
 * one secret store that platform has. None of the three can be derived from the others, and none of
 * them follows the browser's own name (Edge is "Microsoft Edge" on macOS and "Microsoft/Edge/User
 * Data" on Windows), so all five are stated.
 */
interface ChromiumBrowser {
	name: string;
	mac: string;
	win: string;
	linux: string;
	/** The Keychain service and account, both named after the browser rather than after its vendor. */
	keychain: string;
	/**
	 * The `application` attribute the fork stores its Secret Service item under. Edge and Chromium
	 * both ship upstream's own default, so two browsers share one id and neither is a typo.
	 */
	secret: string;
}

const CHROMIUM_BROWSERS: ChromiumBrowser[] = [
	{
		name: "Chrome",
		mac: "Google/Chrome",
		win: "Google/Chrome/User Data",
		linux: "google-chrome",
		keychain: "Chrome",
		secret: "chrome",
	},
	{
		name: "Brave",
		mac: "BraveSoftware/Brave-Browser",
		win: "BraveSoftware/Brave-Browser/User Data",
		linux: "BraveSoftware/Brave-Browser",
		keychain: "Brave",
		secret: "brave",
	},
	{
		name: "Edge",
		mac: "Microsoft Edge",
		win: "Microsoft/Edge/User Data",
		linux: "microsoft-edge",
		keychain: "Microsoft Edge",
		secret: "chromium",
	},
	{
		name: "Vivaldi",
		mac: "Vivaldi",
		win: "Vivaldi/User Data",
		linux: "vivaldi",
		keychain: "Vivaldi",
		secret: "vivaldi",
	},
	{
		name: "Chromium",
		mac: "Chromium",
		win: "Chromium/User Data",
		linux: "chromium",
		keychain: "Chromium",
		secret: "chromium",
	},
];

/**
 * Used for one thing: finding an installed browser so its own icon can be shown. It is a table of
 * its own rather than a field on `CHROMIUM_BROWSERS`, since Firefox is not in that table.
 */
export const BROWSER_BUNDLE_IDS: Record<string, string> = {
	Chrome: "com.google.Chrome",
	Brave: "com.brave.Browser",
	Edge: "com.microsoft.edgemac",
	Vivaldi: "com.vivaldi.Vivaldi",
	Chromium: "org.chromium.Chromium",
	Firefox: "org.mozilla.firefox",
};

const CHROMIUM_PROFILE = /^(?:Default|Profile \d{1,3})$/;

/**
 * macOS guards every other app's data directory, listing and reading alike, and refuses it with
 * `EPERM` to an app nobody has allowed. That refusal used to read as a browser with no profiles, so
 * the minute's refresh failed as "Unsupported browser profile" with nothing logged, the partition kept
 * a session Google had already rotated, and playback surfaced it as a 403 on the stream. Only macOS
 * gets this message: a Windows `EPERM` is far more likely a running browser holding its store.
 */
export const DATA_ACCESS_REFUSED =
	"macOS refused Nixie access to the browser's data. Allow Nixie to read that browser, then try again";

export function accessRefusal(error: unknown, platform = process.platform) {
	const code = (error as { code?: unknown } | undefined)?.code;
	return platform === "darwin" && (code === "EPERM" || code === "EACCES") ? DATA_ACCESS_REFUSED : undefined;
}

/**
 * Whether macOS refuses this app one browser's data, which no retry and no Keychain answer gets past.
 * macOS decides it per folder, so a refused Firefox says nothing about a linked Chrome, and a browser
 * that is not installed answers `ENOENT`, which is not a refusal.
 */
export async function browserRefused(
	browser: string,
	read: (path: string) => Promise<unknown> = readdir,
	platform = process.platform
) {
	const root = browserRoot(browser);
	if (!root) return false;
	return read(root).then(
		() => false,
		(error: unknown) => Boolean(accessRefusal(error, platform))
	);
}

/** Every installed browser whose data macOS refuses, each of which the reader can allow on its own. */
export async function refusedBrowsers(read?: (path: string) => Promise<unknown>, platform = process.platform) {
	const names = [...CHROMIUM_BROWSERS.map(({ name }) => name), "Firefox"];
	const refused = await Promise.all(names.map((name) => browserRefused(name, read, platform)));
	return names.filter((_, index) => refused[index]);
}

function rethrowRefusal(error: unknown): never {
	const refusal = accessRefusal(error);
	throw refusal ? new Error(refusal) : error;
}
const FIREFOX_DEFAULT_PROFILE = /^default(?:-release)?$/;

interface ProfileLocation extends BrowserAccount {
	cookiePath: string;
	/** The browser's own root, which is where `Local State` and the profile directories live. */
	root: string;
	/** Set for Chromium stores, whose values are encrypted. Firefox stores its values in the clear. */
	chromium?: ChromiumBrowser;
}

// One cookie shape across the app. The disk read here and the extension pull both produce it, and
// `writeCookies` takes it, so it lives once in `src/shared` rather than being restated per producer.
export type ImportedCookie = SessionCookie;

export interface ChromiumRow {
	host_key: string;
	name: string;
	value: string;
	encrypted_value: Uint8Array;
	path: string;
	is_secure: number;
	is_httponly: number;
	expires_seconds: number;
}

interface FirefoxRow {
	host: string;
	name: string;
	value: string;
	path: string;
	isSecure: number;
	isHttpOnly: number;
	expiry: number;
}

/**
 * `Local State` and the profile directories sit directly under this on every platform, so the whole
 * platform difference is the path itself. Windows is the one that is not under the home directory:
 * a roaming profile would sync a cookie store keyed to a machine that cannot decrypt it elsewhere,
 * so every fork puts its user data in `LOCALAPPDATA`.
 */
function chromiumRoot(browser: ChromiumBrowser) {
	if (process.platform === "darwin")
		return join(homedir(), "Library", "Application Support", ...browser.mac.split("/"));
	if (process.platform === "win32") return join(process.env.LOCALAPPDATA ?? homedir(), ...browser.win.split("/"));
	// XDG_CONFIG_HOME rather than a hard-coded `.config`, to match native-host-register: a reader who
	// sets it would otherwise get a registered host and an empty profile list.
	return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), ...browser.linux.split("/"));
}

/**
 * The directory holding Firefox's profile directories. macOS and Windows keep them one level down
 * in `Profiles`, and Linux keeps them directly under `~/.mozilla/firefox`, so the platform decides
 * the whole path rather than a root with a fixed suffix. The parameters exist for the unit test:
 * production calls it bare.
 */
export function firefoxRoot(platform = process.platform, env = process.env, home = homedir()) {
	if (platform === "darwin") return join(home, "Library", "Application Support", "Firefox", "Profiles");
	if (platform === "win32") return join(env.APPDATA ?? home, "Mozilla", "Firefox", "Profiles");
	return join(home, ".mozilla", "firefox");
}

/** The directory one browser's profiles are listed from, or nothing for a name outside the table. */
function browserRoot(name: string) {
	const browser = CHROMIUM_BROWSERS.find((candidate) => candidate.name === name);
	return browser ? chromiumRoot(browser) : name === "Firefox" ? firefoxRoot() : undefined;
}

/**
 * The folder macOS protects for one browser, which the reader has to pick in an open panel to allow it:
 * that pick is the only request macOS answers on the spot, since a refused read raises no prompt. What
 * it protects for Firefox is the folder above the profiles this module lists.
 */
export function browserFolder(name: string) {
	const root = browserRoot(name);
	return root && name === "Firefox" ? dirname(root) : root;
}

interface ChromiumProfileInfo {
	name?: string;
	gaia_name?: string;
	is_using_default_name?: boolean;
	user_name?: string;
	gaia_picture_file_name?: string;
}

/**
 * A Chromium fork keeps `Local State` beside its profiles: plain JSON, one file for the whole
 * browser, and no Keychain access of any kind. It is the only place a profile's display name and
 * its signed-in account are stated without decrypting anything.
 */
// The file states its own shape, but nothing enforces it: a field can arrive as an object or a
// number, and that value is a React child once it reaches the sign-in screen, so only a real,
// non-empty string survives the read.
const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

export function profileIdentity(localState: unknown, profile: string) {
	const cache = (localState as { profile?: { info_cache?: Record<string, ChromiumProfileInfo> } })?.profile?.info_cache;
	const info = cache?.[profile];
	if (!info) return undefined;
	// A profile nobody renamed carries a name Chrome wrote itself, in Chrome's own UI language rather
	// than this reader's ("Il tuo Chrome", "Person 1"), which names no account at all. `gaia_name` is
	// the signed-in account's own name and is not localised, so it stands in wherever Chrome flags its
	// name as the default one. A name the reader chose is theirs and is kept as it is.
	return {
		accountName: (info.is_using_default_name ? text(info.gaia_name) : undefined) ?? text(info.name),
		accountEmail: text(info.user_name),
		picture: text(info.gaia_picture_file_name),
	};
}

/**
 * Sandboxing the network service moved the cookie store down into a `Network` directory of its own,
 * and a profile that predates that move keeps it where it was, so one machine can hold both shapes.
 * Windows and Linux are already entirely on the moved one, which is why this cannot stay implicit.
 */
async function cookieStore(profileDirectory: string) {
	const moved = join(profileDirectory, "Network", "Cookies");
	const exists = await access(moved).then(
		() => true,
		() => false
	);
	return exists ? moved : join(profileDirectory, "Cookies");
}

/** Every profile this platform can read, whether or not it holds a YouTube session. */
async function locateProfiles(): Promise<ProfileLocation[]> {
	const locations: ProfileLocation[] = [];
	for (const browser of CHROMIUM_BROWSERS) {
		const root = chromiumRoot(browser);
		const entries = await readdir(root).catch(() => []);
		for (const profile of entries
			.filter((entry) => CHROMIUM_PROFILE.test(entry))
			.sort((first, second) => first.localeCompare(second))) {
			locations.push({
				browser: browser.name,
				profile,
				label: profile === "Default" ? undefined : profile,
				cookiePath: await cookieStore(join(root, profile)),
				root,
				chromium: browser,
			});
		}
	}

	const profiles = firefoxRoot();
	for (const profile of (await readdir(profiles).catch(() => [])).sort((first, second) =>
		first.localeCompare(second)
	)) {
		// Firefox names a profile directory `<random>.<name>`, and only the name is worth showing.
		const name = profile.slice(profile.indexOf(".") + 1);
		locations.push({
			browser: "Firefox",
			profile,
			label: FIREFOX_DEFAULT_PROFILE.test(name) ? undefined : name,
			cookiePath: join(profiles, profile, "cookies.sqlite"),
			root: profiles,
		});
	}
	return locations;
}

/** The browser keeps its store locked while running, so every read happens against a throwaway copy. */
async function withCookieDatabase<T>(path: string, read: (database: DatabaseSync) => T) {
	// mkdtemp rather than a named file in the temp root: Firefox stores its cookie values in the clear,
	// and on Linux the temp root is `/tmp`, shared by every user. mkdtemp creates a 0700 directory, so
	// the copy inside it is unreadable to anyone else even though the temp root is listable. macOS and
	// Windows have a per-user temp directory, but the directory is the honest fix on all three.
	const dir = await mkdtemp(join(tmpdir(), "nixie-cookies-"));
	const copy = join(dir, "db");
	let database: DatabaseSync | undefined;
	try {
		await copyFile(path, copy).catch(rethrowRefusal);
		// Recent writes can still be sitting in the write-ahead log. There is none once the browser has closed,
		// but one that will not copy leaves an incomplete store, which would read as a browser signed out.
		await copyFile(`${path}-wal`, `${copy}-wal`).catch((error: unknown) => {
			if ((error as { code?: unknown }).code !== "ENOENT") rethrowRefusal(error);
		});
		database = new DatabaseSync(copy, { readOnly: true });
		return read(database);
	} finally {
		try {
			database?.close();
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	}
}

/**
 * Chromium counts from 1601-01-01, cookies count from the epoch, and 0 means a session cookie.
 * The query divides the raw microseconds down first because they overflow a JavaScript number.
 */
export function cookieExpiry(expiresSeconds: number) {
	return expiresSeconds > 0 ? expiresSeconds - 11_644_473_600 : undefined;
}

/** Chromium 130 and later prefix the plaintext with a hash of the cookie's own domain. */
export function stripDomainHash(plain: Buffer, hostKey: string) {
	const domainHash = createHash("sha256").update(hostKey).digest();
	return (plain.subarray(0, 32).equals(domainHash) ? plain.subarray(32) : plain).toString("utf8");
}

/**
 * The three-byte prefix names where the key came from and not what the value was encrypted with, so
 * it cannot select the cipher on its own: macOS and Linux both write `v10` over AES-128-CBC, and
 * Windows writes the same `v10` over AES-256-GCM. `v11` is Linux's word for a key a real keyring
 * answered for, against the `v10` it writes when it fell back to the hard-coded password, and both
 * are the same cipher over a key derived the same way.
 */
const CBC_SCHEMES = new Set(["v10", "v11"]);

/** The three-byte prefix a Chromium value opens with. */
export function schemeOf(encrypted: Uint8Array) {
	return Buffer.from(encrypted.subarray(0, 3)).toString("utf8");
}

export function decryptCbc(encrypted: Uint8Array, key: Buffer, hostKey: string) {
	const buffer = Buffer.from(encrypted);
	if (!CBC_SCHEMES.has(schemeOf(buffer))) throw new Error("Unsupported cookie encryption");
	const decipher = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, " "));
	const plain = Buffer.concat([decipher.update(buffer.subarray(3)), decipher.final()]);
	return stripDomainHash(plain, hostKey);
}

const GCM_NONCE_LENGTH = 12;
const GCM_TAG_LENGTH = 16;

/** Chrome 127 and later wrap the key a second time and hand it back to their own signed binary only. */
export const APP_BOUND_SCHEME = "v20";

export function decryptGcm(encrypted: Uint8Array, key: Buffer, hostKey: string) {
	const buffer = Buffer.from(encrypted);
	const scheme = schemeOf(buffer);
	// App-bound is a refusal rather than a gap: the elevation service behind it validates the calling
	// executable's own signature, so nothing Nixie can do reaches that key, and a profile written under
	// it has to be listed as unreadable rather than attempted. The message is what says which it was.
	if (scheme === APP_BOUND_SCHEME) throw new Error("App-bound encryption is not supported");
	if (scheme !== "v10") throw new Error("Unsupported cookie encryption");
	// A buffer shorter than the prefix, nonce and tag has no ciphertext, and slicing it would hand an
	// empty body and a short tag to the cipher. The per-row caller already swallows a throw, but this is
	// exported and unit tested on its own.
	if (buffer.length < 3 + GCM_NONCE_LENGTH + GCM_TAG_LENGTH) throw new Error("Cookie value too short");
	const nonce = buffer.subarray(3, 3 + GCM_NONCE_LENGTH);
	const body = buffer.subarray(3 + GCM_NONCE_LENGTH, buffer.length - GCM_TAG_LENGTH);
	const decipher = createDecipheriv("aes-256-gcm", key, nonce);
	decipher.setAuthTag(buffer.subarray(buffer.length - GCM_TAG_LENGTH));
	return stripDomainHash(Buffer.concat([decipher.update(body), decipher.final()]), hostKey);
}

export function storageKeyFromPassword(password: string) {
	return pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");
}

/** Same salt and same length as macOS, one iteration rather than 1003. Upstream never unified them. */
export function linuxStorageKey(password: string) {
	return pbkdf2Sync(password, "saltysalt", 1, 16, "sha1");
}

/**
 * Windows keeps its key in `Local State` rather than in any secret store, wrapped with DPAPI under
 * the logged-in user and tagged with a five-byte marker upstream strips before unwrapping. Reading
 * it is pure, unwrapping it is not, so the two are separate.
 */
export function windowsWrappedKey(localState: unknown) {
	const encoded = (localState as { os_crypt?: { encrypted_key?: unknown } })?.os_crypt?.encrypted_key;
	if (typeof encoded !== "string" || !encoded) throw new Error("Browser states no cookie encryption key");
	const wrapped = Buffer.from(encoded, "base64");
	if (wrapped.subarray(0, 5).toString("utf8") !== "DPAPI") throw new Error("Unsupported cookie encryption key");
	return wrapped.subarray(5);
}

/** Reading this is what raises the one permission prompt the user has to approve. */
async function keychainPassword(keychain: string) {
	const { stdout } = await execFileAsync("/usr/bin/security", [
		"find-generic-password",
		"-w",
		"-s",
		`${keychain} Safe Storage`,
		"-a",
		keychain,
	]);
	return stdout.trim();
}

interface KeyringLookup {
	/** False when `secret-tool` itself is not installed, which is the stock Ubuntu case. */
	installed: boolean;
	/** The password the keyring answered with, or nothing when it is missing, locked or empty. */
	password?: string;
}

/**
 * `secret-tool` ships with libsecret-tools and is the only way to the Secret Service that costs no
 * dependency, but stock Ubuntu does not install it and no keyring may be running at all. The two are
 * told apart so the error can say which to fix, and neither is an answer: only a password is.
 */
async function secretToolPassword(secret: string): Promise<KeyringLookup> {
	try {
		const { stdout } = await execFileAsync("secret-tool", ["lookup", "application", secret]);
		return { installed: true, password: stdout.trim() || undefined };
	} catch (error) {
		return { installed: (error as NodeJS.ErrnoException).code !== "ENOENT" };
	}
}

/**
 * Chromium on Linux writes `v10` over the hard-coded "peanuts" password and `v11` over the one the
 * keyring holds, and a profile that gained a keyring after its first run carries both at once, so
 * one key for the whole store loses one half of it. A `v11` row with no keyring to answer for it is
 * the store being unreadable rather than one row to skip, which is why this throws instead.
 */
export function linuxStorageKeys({ installed, password }: KeyringLookup): StorageKey {
	const fallback = linuxStorageKey("peanuts");
	const keyring = password === undefined ? undefined : linuxStorageKey(password);
	return {
		scheme: "cbc",
		transient: keyring === undefined,
		keyFor(prefix) {
			if (prefix !== "v11") return fallback;
			if (keyring) return keyring;
			throw new Error(
				installed
					? "Nixie could not read the system keyring. Unlock the keyring and try again."
					: "Nixie could not read the system keyring. Install libsecret-tools and try again."
			);
		},
	};
}

/**
 * DPAPI has no interface outside the Win32 API: no command of its own, and unwrapping in process
 * would need a native module. PowerShell is on every Windows install and reaches .NET, so it is
 * spawned for this and for nothing else. `-Command` concatenates its remaining arguments into one
 * command string and reparses it, so the wrapped key is safe not because it stays out of the parser
 * but because it is re-encoded base64 (`A-Za-z0-9+/=`), none of which is a metacharacter where it
 * lands after the script block. It is passed as a trailing argument rather than interpolated so a
 * future edit cannot turn it into code.
 */
const DPAPI_SCRIPT =
	"& { Add-Type -AssemblyName System.Security; [Convert]::ToBase64String(" +
	"[System.Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($args[0]), $null, 'CurrentUser')) }";

// The absolute path, never the bare name: the app installs per user into a writable directory that is
// also the process working directory, and libuv searches the working directory before PATH on Windows,
// so a planted `powershell.exe` beside the app would otherwise run with the app's identity and be
// handed the wrapped key. macOS uses `/usr/bin/security` for the same reason.
function windowsSystem32(exe: string) {
	return join(process.env.SystemRoot ?? "C:\\Windows", "System32", exe);
}

async function dpapiUnprotect(wrapped: Buffer) {
	// windowsHide, or a console window flashes over the sign-in screen for every unwrap.
	const { stdout } = await execFileAsync(
		windowsSystem32("WindowsPowerShell\\v1.0\\powershell.exe"),
		["-NoProfile", "-NonInteractive", "-Command", DPAPI_SCRIPT, wrapped.toString("base64")],
		{ windowsHide: true }
	);
	const key = Buffer.from(stdout.trim(), "base64");
	// A refusal comes back as an empty stdout rather than a non-zero exit, so the length is the check.
	// Constrained Language Mode (WDAC, AppLocker) blocks Add-Type, which is one way this arrives empty.
	if (key.length !== 32) throw new Error("Unusable cookie encryption key");
	return key;
}

export interface StorageKey {
	scheme: "cbc" | "gcm";
	/** The key a row was written under, chosen by its three-byte prefix. Linux is the only platform where that varies. */
	keyFor(prefix: string): Buffer;
	/** Set when the answer was incomplete and is worth asking for again on the next read. */
	transient?: boolean;
}

/**
 * One browser's key, held for as long as the app runs. `cookieHeader` re-reads the linked profile
 * every minute, and each read would otherwise be a Keychain dialog, a keyring lookup or a PowerShell
 * process. It is keyed by root rather than by profile, since a fork encrypts every profile it holds
 * with the same key. A rejection is dropped rather than held, and so is a Linux answer no keyring
 * took part in: a keyring that was locked when it was asked answers once it is unlocked, and the
 * next minute is the next chance.
 */
const storageKeys = new Map<string, Promise<StorageKey>>();

function storageKey(browser: ChromiumBrowser, root: string) {
	const held = storageKeys.get(root);
	if (held) return held;
	const pending = resolveStorageKey(browser, root);
	storageKeys.set(root, pending);
	void pending.then(
		(resolved) => resolved.transient && storageKeys.delete(root),
		() => storageKeys.delete(root)
	);
	return pending;
}

async function resolveStorageKey(browser: ChromiumBrowser, root: string): Promise<StorageKey> {
	if (process.platform === "darwin") {
		const key = storageKeyFromPassword(await keychainPassword(browser.keychain));
		return { scheme: "cbc", keyFor: () => key };
	}
	if (process.platform === "win32") {
		const localState: unknown = JSON.parse(await readFile(join(root, "Local State"), "utf8"));
		const key = await dpapiUnprotect(windowsWrappedKey(localState));
		return { scheme: "gcm", keyFor: () => key };
	}
	// ponytail: a v10-only store with no keyring re-runs secret-tool once a minute, which is one short
	// process; hold the fallback too if that ever shows up.
	return linuxStorageKeys(await secretToolPassword(browser.secret));
}

/** The rows of a Chromium store as session cookies, the encrypted ones decrypted under the held key. */
export function decryptChromiumRows(rows: ChromiumRow[], { scheme, keyFor }: StorageKey) {
	const cookies: ImportedCookie[] = [];
	const decrypt = scheme === "gcm" ? decryptGcm : decryptCbc;
	for (const row of rows) {
		let value = row.value;
		if (!value) {
			// Outside the try on purpose: a key that cannot be had is the whole import failing, and the
			// error says what to do about it.
			const key = keyFor(schemeOf(row.encrypted_value));
			try {
				// Older rows are stored in the clear, everything current is encrypted.
				value = decrypt(row.encrypted_value, key, row.host_key);
			} catch {
				// One cookie the store will not give up is not worth failing the import over. A profile
				// caught mid-migration to app-bound keys carries both schemes at once, and what the
				// session needs is SAPISID and its neighbours rather than every row in the store.
				continue;
			}
		}
		if (!value) continue;
		cookies.push({
			name: row.name,
			value,
			domain: row.host_key,
			path: row.path,
			secure: Boolean(row.is_secure),
			httpOnly: Boolean(row.is_httponly),
			expirationDate: cookieExpiry(row.expires_seconds),
		});
	}
	return cookies;
}

// Separate Firefox cookie jars must never overwrite each other in Electron's single jar.
// Containers and third-party partitions require a separate profile selection UI, not a merge.
// Recent Firefox stores `expiry` in milliseconds, older releases in seconds. Read as seconds, every expired row that
// Firefox has not purged yet passes as live: YouTube's short-lived `ST-*` cookies then pile into one
// Cookie header that Google refuses with HTTP 413. No expiry in seconds reaches 1e11 (year 5138),
// so the magnitude tells the two schemas apart per row.
const FIREFOX_EXPIRY = "(CASE WHEN expiry > 100000000000 THEN expiry / 1000 ELSE expiry END)";
const FIREFOX_SESSION = `(host = 'youtube.com' OR host LIKE '%.youtube.com') AND originAttributes = '' AND (expiry = 0 OR ${FIREFOX_EXPIRY} > unixepoch()) AND value <> ''`;

export function readFirefoxCookies(database: DatabaseSync): ImportedCookie[] {
	const rows = database
		.prepare(
			`SELECT host, name, value, path, isSecure, isHttpOnly, ${FIREFOX_EXPIRY} AS expiry FROM moz_cookies WHERE ${FIREFOX_SESSION}`
		)
		.all();
	return (rows as unknown as FirefoxRow[]).map((row) => ({
		name: row.name,
		value: row.value,
		domain: row.host,
		path: row.path,
		secure: Boolean(row.isSecure),
		httpOnly: Boolean(row.isHttpOnly),
		expirationDate: row.expiry > 0 ? row.expiry : undefined,
	}));
}

const SIGNED_IN = {
	chromium: "SELECT 1 AS held FROM cookies WHERE host_key LIKE '%youtube.com' AND name = 'SAPISID' LIMIT 1",
	// Windows is the one platform that can hold a session it cannot read, so the row is asked what
	// scheme it was written under. `substr` over a BLOB is bytes rather than characters, and reading
	// three of them raises no prompt and touches no key: this runs for every profile on every listing.
	windows:
		"SELECT substr(encrypted_value, 1, 3) AS scheme FROM cookies WHERE host_key LIKE '%youtube.com' AND name = 'SAPISID' LIMIT 1",
	firefox: `SELECT 1 AS held FROM moz_cookies WHERE ${FIREFOX_SESSION} AND name = 'SAPISID' LIMIT 1`,
};

/**
 * A profile whose values are app-bound is offered to nobody: listing it would put a row on the
 * sign-in screen that can only fail once it is pressed, and the failure names an elevation service
 * rather than anything the reader can act on.
 */
export function isAppBound(scheme: unknown) {
	if (typeof scheme === "string") return scheme === APP_BOUND_SCHEME;
	if (!(scheme instanceof Uint8Array)) return false;
	return Buffer.from(scheme).toString("utf8") === APP_BOUND_SCHEME;
}

/** Browser profiles holding a YouTube session. Reading names needs no access to any stored secret. */
export async function listBrowserAccounts(defaultBrowser?: string): Promise<BrowserAccount[]> {
	const accounts: BrowserAccount[] = [];
	// One `Local State` covers a whole browser, so it is read once rather than once per profile.
	const localStates = new Map<string, unknown>();
	for (const location of await locateProfiles()) {
		const query = location.chromium
			? process.platform === "win32"
				? SIGNED_IN.windows
				: SIGNED_IN.chromium
			: SIGNED_IN.firefox;
		const signedIn = await withCookieDatabase(location.cookiePath, (database) => database.prepare(query).get()).catch(
			() => undefined
		);
		if (!signedIn) continue;
		// Only the Windows query states a scheme, so only Windows drops a profile here. The other two
		// are listed optimistically: what makes a profile unreadable there is a Keychain refusal or a
		// locked keyring, and asking either of them once per profile just to draw a list is the prompt
		// storm the import itself is allowed to raise once.
		if (isAppBound((signedIn as { scheme?: unknown }).scheme)) continue;

		// Firefox states none of this, so its rows carry the label they already had and nothing else.
		if (!location.chromium) {
			accounts.push({ browser: location.browser, profile: location.profile, label: location.label });
			continue;
		}
		if (!localStates.has(location.root)) {
			localStates.set(
				location.root,
				await readFile(join(location.root, "Local State"), "utf8")
					.then((raw) => JSON.parse(raw) as unknown)
					.catch(() => undefined)
			);
		}
		const identity = profileIdentity(localStates.get(location.root), location.profile);
		// The picture crosses the bridge as a data URL, so the renderer holds no filesystem path.
		// The name comes out of another application's file, so it is not trusted to stay inside
		// the profile directory: basename strips any path it tries to walk out on.
		const avatar = identity?.picture
			? await readFile(join(location.root, location.profile, basename(identity.picture)))
					.then((file) => `data:image/png;base64,${file.toString("base64")}`)
					.catch(() => undefined)
			: undefined;
		accounts.push({
			browser: location.browser,
			profile: location.profile,
			label: location.label,
			accountName: identity?.accountName,
			accountEmail: identity?.accountEmail,
			avatar,
		});
	}
	// Whatever opens links is the browser the user is most likely signed in to, so offer it first.
	const preferred = ({ browser }: BrowserAccount) =>
		Number(Boolean(defaultBrowser?.toLowerCase().includes(browser.toLowerCase())));
	return accounts.sort((first, second) => preferred(second) - preferred(first));
}

export async function readYouTubeCookies(account: BrowserAccount): Promise<ImportedCookie[]> {
	// Matching against what was found is what keeps a renderer value out of the path it reads.
	const location = (await locateProfiles()).find(
		(candidate) => candidate.browser === account.browser && candidate.profile === account.profile
	);
	if (!location) {
		// `locateProfiles` lists what it can and skips the rest, so a root macOS refused looks like an
		// absent profile. The linked browser's root is asked once more to tell the two apart.
		if (await browserRefused(account.browser)) throw new Error(DATA_ACCESS_REFUSED);
		throw new Error("Unsupported browser profile");
	}

	if (!location.chromium) {
		return withCookieDatabase(location.cookiePath, readFirefoxCookies);
	}

	const held = await storageKey(location.chromium, location.root);
	const rows = await withCookieDatabase(location.cookiePath, (database) =>
		database
			.prepare(
				"SELECT host_key, name, value, encrypted_value, path, is_secure, is_httponly, expires_utc / 1000000 AS expires_seconds FROM cookies WHERE host_key LIKE '%youtube.com'"
			)
			.all()
	);
	return decryptChromiumRows(rows as unknown as ChromiumRow[], held);
}
