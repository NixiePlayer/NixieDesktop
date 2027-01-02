import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { release } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
	app,
	BrowserWindow,
	clipboard,
	dialog,
	ipcMain,
	Menu,
	nativeImage,
	nativeTheme,
	net,
	Notification,
	protocol,
	safeStorage,
	session,
	shell,
	type IpcMainInvokeEvent,
} from "electron";
// Destructured from the default export rather than imported by name: electron-updater is CommonJS,
// and a named import of it from an ES module resolves to nothing at runtime.
import electronUpdater from "electron-updater";
import { Parser } from "youtubei.js";
import type {
	AudioQuality,
	AuthState,
	BrowserAccess,
	BrowserList,
	ExtensionSource,
	PersistedState,
	ScrollGesture,
	Track,
	UpdateState,
} from "../src/shared/contracts";
import type { LinkedAccount } from "../src/shared/contracts";
import { diagnosticIssueUrl, diagnosticReport } from "../src/shared/diagnostics";
import { artistNames } from "../src/shared/entities";
import { messagesFor, resolveLanguage } from "../src/shared/i18n";
import {
	validateAccountChoice,
	validateBrowserAccount,
	validateDocumentName,
	validateInstallId,
	validateLinkedAccount,
	validateMusicCommand,
	validateMusicQuery,
	validatePairingSecret,
	validateState,
	validateTrack,
} from "../src/shared/validation";
import {
	BROWSER_BUNDLE_IDS,
	browserFolder,
	browserRefused,
	DATA_ACCESS_REFUSED,
	type ImportedCookie,
	listBrowserAccounts,
	readYouTubeCookies,
	refusedBrowsers,
} from "./browser-cookies";
import { configureRestrictedEvaluator, evaluateRestricted } from "./decipher";
import { HomeComposer } from "./home-composer";
import { HomeStore } from "./home-store";
import { LocalLogger } from "./logger";
import { LyricsClient } from "./lyrics";
import { SecureResourceRegistry } from "./media-protocol";
import { EXTENSION_ID, NATIVE_HOST_NAME, registerNativeHost } from "./native-host-register";
import { EXTENSION_DISCONNECTED, EXTENSION_TIMED_OUT, NativeHostServer } from "./native-host-server";
import { StateStore } from "./state-store";
import { type Channel, onParserError, YouTubeAdapter } from "./youtube-adapter";

const authPartition = "persist:nixie-auth";
// Exact hostnames, so `youtube.com` does not stand in for `www.youtube.com`. A link to a host that
// is not named here opens nothing at all, silently, which is the easy mistake when adding one.
const externalHosts = new Set([
	"github.com",
	"lrclib.net",
	"developers.google.com",
	"electronjs.org",
	"music.youtube.com",
	"www.youtube.com",
	"policies.google.com",
	"myactivity.google.com",
]);
const csp = [
	"default-src 'self'",
	"script-src 'self'",
	"style-src 'self' 'unsafe-inline'",
	"font-src 'self'",
	"img-src 'self' data: nixie:",
	"media-src 'self' nixie:",
	// `nixie:` is here because the lyrics panel fetches nixie://app/lyrics from the renderer.
	"connect-src 'self' nixie: https://lrclib.net",
	"object-src 'none'",
	"base-uri 'none'",
	"frame-ancestors 'none'",
].join("; ");

protocol.registerSchemesAsPrivileged([
	{
		scheme: "nixie",
		privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
	},
]);

// A development window sits beside an installed one, so it says so in the app menu and the About
// panel. The Dock label and the Cmd-Tab entry read the bundle instead, which is what
// `scripts/dev-app-name.mjs` writes, and `build.productName` for a packaged build.
const APP_NAME = process.env.VITE_DEV_SERVER_URL ? "Nixie (Dev)" : "Nixie (Beta)";
// What everything on disk is filed under, which never follows the name on screen. Electron reads the
// app name while it starts and names the keychain entry behind `safeStorage` after it ("Nixie Safe
// Storage"), so a released app that started as "Nixie (Beta)" could not decrypt what an earlier version
// stored, and its data directory would be a new, empty one. `whenReady` puts the visible name in place
// once Electron has read this one.
const STORAGE_NAME = process.env.VITE_DEV_SERVER_URL ? "Nixie (Dev)" : "Nixie";

app.setName(STORAGE_NAME);
// The data path carries the channel, so a development run holds its own linked account, settings,
// playback state and cookies, and the two can be open at once: one profile directory shared between
// two Chromium processes is two writers on the same cookie and Local Storage databases. It is set
// rather than left to Electron so the packaged path stays `Nixie` whatever the bundle is called.
app.setPath("userData", join(app.getPath("appData"), STORAGE_NAME));

// Windows attributes a toast, a taskbar group and the media transport controls to this id, and draws
// nothing at all when it does not match the Start Menu shortcut the installer writes, which carries the
// appId. It is a no-op on macOS and Linux, so it is set unconditionally rather than guarded.
app.setAppUserModelId("com.theedoran.nixiedesktop");

// One instance per data path. macOS keeps a second launch off the bundle through LaunchServices, but
// nothing does on Windows or Linux, where a second copy is a second writer on the state file, the log
// and the auth partition. `exit` rather than `quit`: quitting is asynchronous and the startup chain
// below would run in the process that is already leaving. This also fixes the one macOS path that was
// never protected, two `pnpm dev` runs sharing the dev channel's single userData.
if (!app.requestSingleInstanceLock()) app.exit(0);

// macOS draws overlay scrollbars: they float over the content, take no layout width and fade out when
// nothing is scrolling, which is what every page in this app is laid out against. Windows and Linux
// draw a classic gutter instead, always visible and eating width. Chromium has overlay bars on those two
// behind a feature of its own, but on Windows it gives way to the "Always show scrollbars" accessibility
// setting, so the app's own scrollers draw their bar through `OverlayScroll` and do not depend on it.
// The feature stays for every other scroller (menus, dialogs, text areas), where an overlay bar is still
// better whenever the system allows one. It must be set before the app is ready.
if (process.platform !== "darwin") app.commandLine.appendSwitch("enable-features", "OverlayScrollbar");

// `release()` is a kernel version and says nothing about which system it came from, so the diagnostics
// line names the platform itself. An unrecognised one prints its own `process.platform`, which is the
// only honest thing left to say about it.
const OS_NAMES: Record<string, string> = { darwin: "macOS", win32: "Windows", linux: "Linux" };

// Nothing upstream needs to know this is Electron, and YouTube serves cut-down responses to clients
// that say so, so every request goes out as the plain Chrome underneath.
app.userAgentFallback = app.userAgentFallback.replace(/\s(?:nixie|Electron)\/\S+/gi, "");

let mainWindow: BrowserWindow | undefined;
// The window's close button hides it rather than destroying it, so this is what tells a real quit
// from a close: it is set by `before-quit`, which is the only path Cmd-Q and the Dock's Quit take.
let quitting = false;
let stateStore: StateStore;
let logger: LocalLogger;
let youtube: YouTubeAdapter;
let home: HomeComposer;
let nativeHost: NativeHostServer;
const resources = new SecureResourceRegistry({
	log: (message) => void logger.write("error", message),
	// In development the renderer is served by Vite, so the decks fetch the stream cross-origin.
	// An Origin header carries no path, so the dev URL is reduced to its origin before comparing.
	allowedOrigins: ["nixie://app", process.env.VITE_DEV_SERVER_URL]
		.filter((value) => value !== undefined)
		.map((value) => (value.startsWith("http") ? new URL(value).origin : value)),
});
// Deferred rather than passed by value: the adapter and the store are built on `whenReady`, this runs
// before them.
const lyrics = new LyricsClient(
	(videoId) => youtube.lyrics(videoId),
	() => stateStore.snapshot.settings.flowingLyrics === true
);

function trusted(event: IpcMainInvokeEvent) {
	const url = event.senderFrame?.url ?? "";
	const devUrl = process.env.VITE_DEV_SERVER_URL;
	if (url.startsWith("nixie://app/")) return;
	if (devUrl && new URL(url).origin === new URL(devUrl).origin) return;
	throw new Error("Untrusted IPC sender");
}

function handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) {
	ipcMain.handle(channel, async (event, ...args) => {
		trusted(event);
		try {
			return await listener(event, ...args);
		} catch (error) {
			await logger.failure(channel, error);
			throw error;
		}
	});
}

/** Which browser profile the session was adopted from, so the copy can follow that profile. */
function linkPath() {
	return join(app.getPath("userData"), "linked-account.json");
}

/**
 * The linked browser, when macOS refuses Nixie its data: a session read off that profile cannot be kept
 * fresh and stops playing within minutes of Google rotating it. A link through the extension reads
 * nothing off disk and is never blocked, and with no link at all the sign-in view offers each refused
 * browser itself. Asked by `auth:state` rather than inside `authState`, which `linkSession` also runs
 * before the link it is about to write exists.
 */
async function blockedLink() {
	try {
		const link: unknown = JSON.parse(await readFile(linkPath(), "utf8"));
		validateLinkedAccount(link);
		return link.source !== "extension" && (await browserRefused(link.browser)) ? link.browser : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Asks the reader for one browser's folder through the system open panel. macOS raises no prompt for
 * another app's data, but a folder picked in its own panel is allowed at once, with everything under it,
 * and stays allowed after a restart. The path comes from the table and the picked one is never used: the
 * answer is whether the browser's own folder can be read now, so picking another folder is a refusal.
 */
async function allowBrowser(browser: unknown): Promise<BrowserAccess> {
	const folder = typeof browser === "string" ? browserFolder(browser) : undefined;
	if (typeof browser !== "string" || !folder) throw new TypeError("Invalid browser");
	const m = messagesFor(appLanguage()).main;
	const result = await dialog.showOpenDialog(mainWindow!, {
		defaultPath: folder,
		message: m.allowBrowserMessage(browser),
		buttonLabel: m.allowBrowser,
		// The folder sits in `~/Library`, which the panel hides unless it is told otherwise.
		properties: ["openDirectory", "showHiddenFiles"],
	});
	if (result.canceled) return "cancelled";
	const access = (await browserRefused(browser)) ? "refused" : "allowed";
	await logger.write(access === "allowed" ? "info" : "warn", `browser access: ${browser} ${access}`);
	if (access === "allowed") {
		// The failed read stamped its minute, and the state asked for next has to read the profile again.
		refreshedAt = 0;
		lastBrowserRefreshFailure = undefined;
	}
	return access;
}

/**
 * The cover as a native image, fetched through the protocol's own host check rather than beside it.
 * macOS draws it as the notification's content image, which is the thumbnail on its trailing edge.
 */
async function artworkIcon(url: string | undefined) {
	const id = url?.startsWith("nixie://app/artwork/") ? url.split("/").at(-1) : undefined;
	if (!id || !url) return undefined;
	const response = await resources.handleArtwork(new Request(url), id).catch(() => undefined);
	if (!response?.ok) return undefined;
	const image = nativeImage.createFromBuffer(Buffer.from(await response.arrayBuffer()));
	return image.isEmpty() ? undefined : image;
}

/**
 * Whether the platform refused the last banner. Nothing here can ask it in advance: Electron exposes
 * no authorization status, macOS keeps its own behind a framework call, and a permission that is
 * merely unasked is granted by the first `show()` rather than refused by it. So the only honest
 * signal is a show that comes back failed, and the setting reads this so a switch that is on and
 * silent says why. A show that lands clears it, since permission is granted in System Settings while
 * the app is running and nothing tells us it changed.
 */
let notificationsRefused = false;

/**
 * The banner is worth seeing and the row it leaves behind in Notification Center is not: a track
 * change is over the moment the next one starts, and left alone an evening of listening piles up an
 * entry per song. Electron marks nothing transient on macOS, so the banner is dismissed instead,
 * which is what `close()` does there: it removes the delivered notification from the Center. The
 * delay is the banner's own dwell time, so it is read on screen and leaves nothing after it, and a
 * change arriving inside that window replaces the one before it rather than stacking on it.
 */
const NOTIFICATION_LINGER_MS = 6000;
let lastNotification: { notification: Notification; timer: ReturnType<typeof setTimeout> } | undefined;

function dismissNotification() {
	if (!lastNotification) return;
	clearTimeout(lastNotification.timer);
	lastNotification.notification.close();
	lastNotification = undefined;
}

/**
 * Names the track the queue moved to on its own, or the one a hardware key reached while the app was
 * not on screen. Nothing is drawn while the window has focus: the
 * player is on screen and already says so, and this exists for the times it is not. macOS suppresses
 * a banner from the frontmost app anyway, so this only makes that deliberate.
 *
 * ponytail: silent, and no actions on it. The one sound this app makes is the music.
 */
async function notifyTrackChange(track: Track) {
	const skipped = !Notification.isSupported()
		? "unsupported"
		: stateStore.snapshot.settings.notifyTrackChange === false
			? "setting off"
			: mainWindow?.isFocused()
				? "window focused"
				: undefined;
	// Every reason this draws nothing is silent by design, which leaves no way to tell a gate from a
	// queue move that never asked. Development says which, and names no track: a line reading nothing
	// at all is the answer that the renderer never called, and is worth as much as the others.
	if (!app.isPackaged) void logger.write("info", `notify: ${skipped ?? "showing"}`);
	if (skipped) return;
	const detail = [artistNames(track.artists), track.album?.title].filter(Boolean).join(" · ");
	const notification = new Notification({
		title: track.title,
		body: detail,
		icon: await artworkIcon(track.artworkUrl),
		silent: true,
	});
	notification.on("click", () => {
		mainWindow?.show();
		mainWindow?.focus();
	});
	notification.on("show", () => {
		notificationsRefused = false;
	});
	notification.on("failed", () => {
		notificationsRefused = true;
		void logger.write("warn", "notification refused");
	});
	dismissNotification();
	notification.show();
	lastNotification = { notification, timer: setTimeout(dismissNotification, NOTIFICATION_LINGER_MS) };
}

let refreshedAt = 0;
let refreshInFlight: Promise<void> | undefined;
// Bumped by every `clearSession` and every change of channel. A refresh captures it when it starts and
// writes nothing once it has moved: its cookies belong to a session that was signed out or replaced
// while it was on the wire.
let sessionEpoch = 0;
/** Which of the linked browser's accounts and channels InnerTube speaks as, as the link names it. */
type Identity = Pick<LinkedAccount, "authUser" | "pageId">;
let identity: Identity = {};
/**
 * A choice waiting on the reader, among the browser's accounts and their channels. A sign-in keeps its
 * cookies here and not in the partition, so nothing looks signed in until an account is chosen and has
 * passed the checks. Without `cookies` the choice is a switch, over a session that stays linked.
 */
type PendingChoice = {
	offer: string;
	cookies?: ImportedCookie[];
	link: LinkedAccount;
	accounts: (Channel & { id: string })[];
};
let pendingChoice: PendingChoice | undefined;
/** A sign-in that has its cookies, while it is being checked, and the choice it was picked from if any. */
let linking: { link: LinkedAccount; offer?: string } | undefined;
/** The removal of a sign-in that was dropped. The next one waits for it, or its end would land on that one. */
let ending: Promise<void> | undefined;
/** Set when that removal failed, so the cookies it left in the partition speak for nobody. */
let discarded = false;
/**
 * The account on screen, as the renderer knows it: a token that says nothing, minted again whenever the
 * channel, the session or the account behind it changes. Two accounts can share a display name.
 */
let accountToken: { id: string; of: string; label?: string } | undefined;

/**
 * `login` is the cookie Google mints per sign-in, so a browser signed in to someone else is told apart
 * whatever the names. A lookup that failed has no `label`, which is no evidence of another account.
 */
function accountId(who: Identity, login: string, label?: string) {
	const of = JSON.stringify([who.authUser ?? 0, who.pageId, login]);
	const renamed = label && accountToken?.label && accountToken.label !== label;
	if (accountToken?.of !== of || renamed) accountToken = { id: randomUUID(), of };
	accountToken.label ??= label;
	return accountToken.id;
}
// A linked extension is not gone the moment it is not connected: at a cold start it reconnects on its
// own alarm, a minute or more later. Unseen for this long it is treated as removed, and the copied
// session is cleared as PRIVACY.md promises rather than kept for as long as the app runs.
const EXTENSION_GRACE_MS = 5 * 60_000;
const launchedAt = Date.now();
// Until this launch's first pull, the partition holds what the previous launch pulled.
let extensionPulled = false;
let lastBrowserRefreshFailure: string | undefined;
/** The login the session on screen belongs to. */
let lastLogin: string | undefined;

/**
 * Counted from when the install was last connected, never from its last pull: an app left idle asks for
 * nothing, so a pull can be an hour old over a connection that only just dropped and is on its way back.
 */
const extensionGone = (installId: string) =>
	Date.now() - Math.max(launchedAt, nativeHost.lastSeen(installId)) > EXTENSION_GRACE_MS;

const headerOf = (cookies: { name: string; value: string }[]) =>
	cookies.map(({ name, value }) => `${name}=${value}`).join("; ");

/** The cookie Google mints per sign-in, which is what names the login. Read by name, never by position. */
function loginOf(header: string) {
	const values = new Map(header.split("; ").map((pair) => [pair.split("=", 1)[0], pair.slice(pair.indexOf("=") + 1)]));
	return values.get("SAPISID") ?? values.get("__Secure-3PAPISID");
}

/**
 * Called with every set of cookies the linked browser really answered with. Signed in to someone else, or
 * to nobody, it is no longer the session on screen: an open choice names accounts of the login before by
 * an index that now means another, and the page shows that login's library. A read that failed is neither,
 * so the callers that empty the partition over one do not come through here.
 */
function noteLogin(cookies: ImportedCookie[]) {
	const login = loginOf(headerOf(cookies));
	const replaced = lastLogin !== undefined && login !== lastLogin;
	lastLogin = login;
	// Also with no login before it: at a launch, the editions on disk can outlive the sign-in they are of.
	if (replaced || !login) void forgetHome();
	if (!replaced) return;
	// The one sign-out Nixie does not decide on, so the log says whose it was.
	void logger.write("warn", login ? "linked browser: another sign-in" : "linked browser: signed out of YouTube");
	sessionEpoch += 1;
	pendingChoice = undefined;
	void pushAuthState();
}

/** Home's editions hold the account's listening, so they go with its session, however that one ends. */
const forgetHome = () => home.reset().catch((error: unknown) => logger.failure("home edition clear", error, "warn"));

async function emptyPartition() {
	try {
		await session.fromPartition(authPartition).clearStorageData();
		discarded = false;
	} catch (error) {
		discarded = true;
		// The next read of the session tries again.
		refreshedAt = 0;
		throw error;
	}
}

async function writeCookies(cookies: ImportedCookie[]) {
	const authSession = session.fromPartition(authPartition);
	const epoch = sessionEpoch;
	await authSession.clearStorageData({ storages: ["cookies"] });
	discarded = false;
	for (const cookie of cookies) {
		// A sign-out clears the partition once, so nothing may be added to it afterwards.
		if (epoch !== sessionEpoch) return;
		await authSession.cookies
			.set({
				url: `https://${cookie.domain.replace(/^\./, "")}${cookie.path}`,
				name: cookie.name,
				value: cookie.value,
				// A __Host- cookie is rejected outright if it carries a domain.
				domain: cookie.name.startsWith("__Host-") ? undefined : cookie.domain,
				path: cookie.path,
				secure: cookie.secure,
				httpOnly: cookie.httpOnly,
				expirationDate: cookie.expirationDate,
			})
			// One cookie the store will not take is not worth failing the import: authState decides.
			.catch((error: unknown) => logger.failure("session import: browser value refused", error, "warn"));
	}
}

/**
 * Empties the auth partition and drops the link, after any refresh in flight: one that was already
 * past its read would otherwise write the old cookies back into the partition just cleared. The stamp
 * keeps the next minute's `cookieHeader` calls off a link file that is no longer there.
 */
async function clearSession() {
	// Bumped on the way in, so the refresh in flight skips its write, and again on the way out, so one
	// started while the partition was being cleared (a link read before it was removed) skips it too.
	sessionEpoch += 1;
	await refreshInFlight?.catch(() => undefined);
	try {
		await emptyPartition();
		await rm(linkPath(), { force: true });
	} finally {
		await forgetHome();
	}
	sessionEpoch += 1;
	refreshedAt = Date.now();
	identity = {};
	pendingChoice = undefined;
	accountToken = undefined;
	lastLogin = undefined;
}

/** Refuses to go on with a sign-in or a switch once a sign-out, or another session, has the last word. */
function assertOpen(epoch: number) {
	if (epoch !== sessionEpoch) throw new Error("That sign-in is no longer open. Please start again.");
}

/**
 * `clearSession` for a sign-in that goes on after it, from the epoch it ran under to the one it goes on
 * under. A clear moves the epoch twice, and any more is a sign-out that overlapped it.
 */
async function restartSession(epoch: number) {
	assertOpen(epoch);
	await clearSession();
	assertOpen(epoch + 2);
	return epoch + 2;
}

/** Records the session, unless a sign-out during the write removed the link that the write put back. */
async function writeLink(link: LinkedAccount) {
	const epoch = sessionEpoch;
	const written = JSON.stringify(link);
	await writeFile(linkPath(), written, { mode: 0o600 });
	if (epoch === sessionEpoch) return;
	// Only its own: another sign-in can have been linked since.
	if ((await readFile(linkPath(), "utf8").catch(() => "")) === written) await rm(linkPath(), { force: true });
	assertOpen(epoch);
}

async function pullExtension(link: Extract<LinkedAccount, { source: "extension" }>) {
	const { result: secret } = await safeStorage.decryptStringAsync(Buffer.from(link.pairingKey, "base64"));
	// Asked twice, since one missed answer would otherwise sign the reader out: a browser just back from
	// sleep, or busy, can take longer than the first wait.
	return nativeHost.pull(link.installId, secret).catch((error: unknown) => {
		if ((error as Error).message !== EXTENSION_TIMED_OUT) throw error;
		return nativeHost.pull(link.installId, secret);
	});
}

/**
 * Google rotates `__Secure-1PSIDTS` every few minutes and retires the value that was copied, which
 * leaves the session recognised but downgraded: browsing still answers, and every stream URL it
 * then mints comes back 403. Only the browser profile holds the current value, so it is re-read
 * before a cookie header goes out, at most once a minute. Nothing here can renew the copy on its
 * own: InnerTube answers carry no refreshed cookie, and neither does replaying them through the
 * partition's own session.
 */
async function refreshLinkedCookies() {
	// The in-flight check first: the partition is empty between the clear and the rewrite, and a caller
	// answered off the stamp alone reads that as signed out.
	if (refreshInFlight) return refreshInFlight;
	if (Date.now() - refreshedAt < 60_000) return;
	refreshInFlight = (async () => {
		// Stamped before the read, not after a write that lands: a disk read the platform refuses (a
		// Keychain deny, a locked keyring, a database a running browser holds) would otherwise run again
		// on every request, which on macOS is one Keychain prompt per InnerTube call.
		refreshedAt = Date.now();
		const epoch = sessionEpoch;
		const write = async (cookies: ImportedCookie[]) => {
			if (epoch !== sessionEpoch) throw new Error("Session replaced");
			await writeCookies(cookies);
			if (!cookies.length) await forgetHome();
		};
		let link: unknown;
		try {
			link = JSON.parse(await readFile(linkPath(), "utf8"));
			validateLinkedAccount(link);
			// A switch that moved the epoch has already named another channel than the file just read.
			if (epoch === sessionEpoch) identity = { authUser: link.authUser, pageId: link.pageId };
		} catch (error) {
			await write([]);
			throw error;
		}
		if (link.source !== "extension") {
			const cookies = await readYouTubeCookies(link).catch((error: unknown) => {
				// Once per reason rather than once a minute. A system error's message names the file it
				// failed on, so only its code is written; the module's own messages are fixed strings.
				const code = (error as { code?: unknown }).code;
				const reason = typeof code === "string" ? code : error instanceof Error ? error.message : "unknown";
				if (reason !== lastBrowserRefreshFailure) {
					void logger.failure("browser session refresh", error, "warn");
					// The shell is already up and would go on looking signed in while every stream is refused, so
					// the permission screen replaces it the moment macOS starts refusing, not at the next launch.
					if (reason === DATA_ACCESS_REFUSED && mainWindow && !mainWindow.isDestroyed()) {
						mainWindow.webContents.send("auth:state", {
							status: "data-refused",
							browser: link.browser,
						} satisfies AuthState);
					}
				}
				lastBrowserRefreshFailure = reason;
				throw error;
			});
			lastBrowserRefreshFailure = undefined;
			await write(cookies);
			return noteLogin(cookies);
		}
		const connected = nativeHost.connections().some((connection) => connection.installId === link.installId);
		const gone = extensionGone(link.installId);
		try {
			if (!connected) throw new Error(gone ? "Extension unseen past grace period" : "Extension not connected");
			const cookies = await pullExtension(link);
			await write(cookies);
			extensionPulled = true;
			noteLogin(cookies);
		} catch (error) {
			// Every message on this branch is a fixed string from the host server or safeStorage: no path,
			// no cookie, no token.
			void logger.failure("extension session refresh", error, "warn");
			// A browser that has not reconnected yet is not a refusal: at a cold start the extension comes
			// back on its own alarm, and the partition keeps what the last pull wrote until it does. One
			// that left mid-pull is in the same position. Every other failure (no answer twice over, which is
			// what a reset pairing looks like, or a pairing value that will not decrypt) is a session that must
			// not stay active, and so is an install unseen past the grace period.
			const left = (error as Error).message === EXTENSION_DISCONNECTED;
			if (gone || (connected && !left)) await write([]);
			// The shell's one `auth.state()` answered long ago, so it is told. `write` has already refused
			// an epoch that moved, so nothing here can push over a session that replaced this one.
			if (gone && mainWindow && !mainWindow.isDestroyed()) {
				mainWindow.webContents.send("auth:state", { status: "signed-out" } satisfies AuthState);
			}
			throw error;
		}
	})().finally(() => {
		refreshInFlight = undefined;
	});
	return refreshInFlight;
}

async function cookieHeader() {
	await refreshLinkedCookies().catch(() => undefined);
	if (discarded) return "";
	const cookies = await session.fromPartition(authPartition).cookies.get({ domain: ".youtube.com" });
	return headerOf(cookies);
}

/** Tells the renderer what the session is now. Dropped when a sign-out overlaps the lookup. */
async function pushAuthState() {
	const epoch = sessionEpoch;
	const state = await authState();
	if (epoch === sessionEpoch && mainWindow && !mainWindow.isDestroyed()) {
		mainWindow.webContents.send("auth:state", state);
	}
}

const askEntitlement = (adapter: YouTubeAdapter) =>
	adapter.entitled().catch(async (error: unknown) => {
		await logger.failure("entitlement check", error, "warn");
		return undefined;
	});

/**
 * Nixie plays without advertisements, in the background, and out of its own audio engine, which are
 * three things YouTube sells as Music Premium. Asked of an account that pays for them, it hands back
 * what that account has already bought; asked of a free one, it hands over what YouTube charges for.
 * So a session that holds no subscription is refused here, at the one place every entry passes
 * through, rather than being checked wherever playback happens to start.
 *
 * The probe answers `undefined` when it could not tell, and that allows: a network that was down or a
 * response that arrived without formats is not evidence of anything, and locking a paying listener
 * out of their own music over it is the worse failure by a distance.
 */
async function authState(
	adapter = youtube,
	who = identity,
	entitlement?: Promise<boolean | undefined>
): Promise<AuthState> {
	const login = loginOf(await cookieHeader());
	if (login === undefined) return { status: "signed-out" };
	// A launch whose first refresh failed goes on with the cookies of the last run.
	lastLogin ??= login;
	const epoch = sessionEpoch;
	// The name and the photo are worth one request, not the sign-in gate: an account YouTube will
	// not describe is still an account, and the app does without its name.
	const [account, entitled] = await Promise.all([
		adapter.account().catch(async (error: unknown) => {
			await logger.failure("account lookup", error);
		}),
		entitlement ?? askEntitlement(adapter),
	]);
	await logger.write(
		"info",
		`session check: account ${account ? "available" : "unavailable"}; Premium ${entitled === undefined ? "unknown" : entitled}`
	);
	if (entitled === false) return { status: "unentitled" };
	return {
		status: "authenticated",
		// An answer that a sign-out or a switch overtook must not rename the account there is now.
		account:
			epoch !== sessionEpoch
				? undefined
				: accountId(who, login, account ? `${account.accountName} ${account.handle ?? ""}` : undefined),
		accountName: account?.accountName,
		avatarUrl: account?.avatarUrl,
	};
}

/**
 * Google rejects sign-in from any embedded browser, whatever it claims to be, and its OAuth device
 * tokens are refused by every InnerTube endpoint. Adopting the session from a real browser already
 * on this computer is what is left, so the account arrives already signed in and nobody handles a
 * cookie by hand.
 */
/**
 * Everything a session needs once its cookies are in hand, whichever door they came through: the
 * partition is cleared, the adapter is rebuilt, the entitlement is checked, and the link is written
 * only for a session Nixie will actually play. A refused profile leaves no link behind, so the next
 * attempt starts from nothing. The two callers differ only in where the cookies came from and what
 * `source` the link records. `choice` is what a refused account goes back to: Premium belongs to one
 * channel and not to its neighbours, so the others stay on offer.
 */
async function linkSession(cookies: ImportedCookie[], link: LinkedAccount, choice?: PendingChoice): Promise<AuthState> {
	// Before anything is cleared, since another session can still be linked.
	if (loginOf(headerOf(cookies)) === undefined) throw new Error("That profile is not signed in to YouTube");
	const requested = (linking = { link, offer: choice?.offer });
	let epoch = sessionEpoch;
	try {
		epoch = await restartSession(epoch);
		await writeCookies(cookies);
		assertOpen(epoch);
		lastLogin = loginOf(headerOf(cookies));
		identity = { authUser: link.authUser, pageId: link.pageId };
		youtube = createAdapter();
		// Nixie must not guess which account or channel a session holding several means: the first is only
		// the browser's default. A failed lookup reads as one account, which is the sign-in as it always was.
		if (link.authUser === undefined) {
			const accounts = await youtube.accounts().catch(async (error: unknown) => {
				await logger.failure("account list", error, "warn");
				return [];
			});
			assertOpen(epoch);
			if (accounts.length > 1) {
				await logger.write("info", `session import: ${accounts.length} accounts to choose from`);
				epoch = await restartSession(epoch);
				return offerAccounts({ cookies, link, accounts });
			}
			// The only one on offer is not always the default: the default can be the one YouTube disabled.
			const [only] = accounts;
			if (only) {
				link = { ...link, authUser: only.authUser, pageId: only.pageId };
				identity = { authUser: only.authUser, pageId: only.pageId };
			}
		}
		const state = await authState();
		assertOpen(epoch);
		if (state.status === "unentitled") {
			throw new Error("That account has no YouTube Music Premium subscription, which Nixie requires");
		}
		if (state.status !== "authenticated") throw new Error("That profile is not signed in to YouTube");
		await writeLink(link);
		return state;
	} catch (error) {
		// One that was dropped meanwhile says so, whatever else went wrong with it, and offers nothing again.
		assertOpen(epoch);
		await emptyPartition().catch((failed: unknown) => logger.failure("sign-in cleanup", failed, "warn"));
		assertOpen(epoch);
		pendingChoice = choice;
		throw error;
	} finally {
		if (linking === requested) linking = undefined;
	}
}

/** A sign-in takes over from one that was left at its accounts, whose browser has no more say in it. */
async function beginSignIn() {
	pendingChoice = undefined;
	linking = undefined;
	await ending;
	return sessionEpoch;
}

async function importFromBrowser(account: unknown) {
	validateBrowserAccount(account);
	const epoch = await beginSignIn();
	await logger.write(
		"info",
		`session import: browser ${Object.hasOwn(BROWSER_BUNDLE_IDS, account.browser) ? account.browser : "unknown"}`
	);
	const cookies = await readYouTubeCookies(account);
	await logger.write("info", `session import: ${cookies.length} values read`);
	assertOpen(epoch);
	return linkSession(cookies, { source: "browser", browser: account.browser, profile: account.profile });
}

/** Holds a choice open and answers the renderer's half of it: what to draw, and a token to pick by. */
function offerAccounts(choice: Omit<PendingChoice, "offer" | "accounts"> & { accounts: Channel[] }): AuthState {
	const accounts = choice.accounts.map((account) => ({ ...account, id: randomBytes(18).toString("base64url") }));
	const offer = randomUUID();
	pendingChoice = { ...choice, offer, accounts };
	return {
		status: "choose-account",
		offer,
		accounts: accounts.map(({ id, name, handle, owner, avatarUrl }) => ({ id, name, handle, owner, avatarUrl })),
	};
}

/** The second half of whatever stopped at `choose-account`, for the account the reader picked. */
async function chooseAccount(id: unknown) {
	validateAccountChoice(id);
	const pending = pendingChoice;
	const chosen = pending?.accounts.find((account) => account.id === id);
	if (!pending || !chosen) throw new Error("That sign-in is no longer open. Please start again.");
	const link = { ...pending.link, authUser: chosen.authUser, pageId: chosen.pageId };
	if (!pending.cookies) return switchSession(link);
	const cookies = await currentCookies(pending.cookies, link);
	return linkSession(cookies, link, { ...pending, cookies });
}

/**
 * The cookies a sign-in goes on with once an account is picked, which can be long after they were read.
 * An extension is asked again: signed in to someone else by now, the list on screen is not theirs. One
 * that is not connected has said nothing, so what it gave stands.
 */
async function currentCookies(cookies: ImportedCookie[], link: LinkedAccount) {
	if (link.source !== "extension") return cookies;
	if (!nativeHost.connections().some((connection) => connection.installId === link.installId)) return cookies;
	const epoch = sessionEpoch;
	const current = await pullExtension(link).finally(() => assertOpen(epoch));
	if (loginOf(headerOf(current)) !== loginOf(headerOf(cookies))) {
		await endSignIn();
		assertOpen(epoch);
	}
	return current;
}

/** Drops a sign-in that is not linked yet, with the accounts it offered, and has the renderer close it. */
function endSignIn() {
	const offer = linking ? linking.offer : pendingChoice?.offer;
	// Before the removal, so nothing can be picked during it.
	pendingChoice = undefined;
	linking = undefined;
	// Without an offer there is nothing on screen to close, and the sign-in's own answer says why it ended.
	if (offer && mainWindow && !mainWindow.isDestroyed()) {
		mainWindow.webContents.send("auth:state", { status: "signed-out", offer } satisfies AuthState);
	}
	ending = clearSession().catch((error: unknown) => logger.failure("sign-in cleanup", error, "warn"));
	return ending;
}

/** One that only disconnected has not signed out, and is not among the sources. */
const hasSignedOut = (sources: ExtensionSource[], installId: string) =>
	sources.some((source) => source.installId === installId && !source.signedIn);

/** Ends the sign-in in progress, or the choice it stopped at, once the browser it came from signs out. */
function endSignInOf(sources: ExtensionSource[]) {
	const link = linking?.link ?? (pendingChoice?.cookies && pendingChoice.link);
	if (link?.source === "extension" && hasSignedOut(sources, link.installId)) void endSignIn();
}

let switching: Promise<AuthState> | undefined;

/**
 * Reopens the choice for the linked session, which goes on as it is unless another account is picked.
 * Two asks at once share one answer, since each offer replaces the tokens of the one before it.
 */
function switchAccount() {
	return (switching ??= (async () => {
		const epoch = sessionEpoch;
		const link: unknown = JSON.parse(await readFile(linkPath(), "utf8"));
		validateLinkedAccount(link);
		const accounts = await youtube.accounts();
		// Signed out while YouTube was answering: the offer would link a session that was just removed.
		if (epoch !== sessionEpoch) throw new Error("Session replaced");
		if (!accounts.length) throw new Error("No accounts listed");
		return offerAccounts({ link, accounts });
	})().finally(() => {
		switching = undefined;
	}));
}

/**
 * The same cookies under another channel. It is checked on an adapter of its own, so a channel without
 * Premium is refused with the linked one still playing.
 */
async function switchSession(link: LinkedAccount): Promise<AuthState> {
	const epoch = sessionEpoch;
	const adapter = createAdapter(link);
	// A probe that could not tell is asked once more, since a later one saying no would find the session
	// this replaces already gone.
	const entitled = (await askEntitlement(adapter)) ?? (await askEntitlement(adapter));
	const state = await authState(adapter, link, Promise.resolve(entitled));
	if (state.status === "unentitled") {
		throw new Error("That account has no YouTube Music Premium subscription, which Nixie requires");
	}
	await refreshInFlight?.catch(() => undefined);
	assertOpen(epoch);
	if (state.status !== "authenticated") throw new Error("That profile is not signed in to YouTube");
	// Moved before the write, so no refresh or lookup that began under the old channel lands after it, and
	// stamped so none starts while the link file is half written.
	sessionEpoch += 1;
	refreshedAt = Date.now();
	await writeLink(link);
	identity = { authUser: link.authUser, pageId: link.pageId };
	pendingChoice = undefined;
	youtube = adapter;
	return state;
}

/** The extension's counterpart of importFromBrowser: pull the profile's cookies through the host. */
async function protectPairingSecret(secret: string) {
	if (!(await safeStorage.isAsyncEncryptionAvailable()))
		throw new Error("Secure storage is not available on this computer");
	if (process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text") {
		throw new Error("Unlock a system keyring before pairing the extension");
	}
	return (await safeStorage.encryptStringAsync(secret)).toString("base64");
}

async function importFromExtension(installId: unknown, pairingSecret: unknown) {
	validateInstallId(installId);
	validatePairingSecret(pairingSecret);
	const source = nativeHost.connections().find((connection) => connection.installId === installId);
	if (!source) throw new Error("That browser is no longer connected");
	const epoch = await beginSignIn();
	// Before the pull: a platform that cannot hold the secret refuses here, without asking the browser
	// for cookies that would only be thrown away.
	await logger.write("info", "session import: extension");
	const pairingKey = await protectPairingSecret(pairingSecret);
	// The answer can have been read before a sign-out that is announced ahead of it. Another session may
	// still be linked at this point, so this one is only refused and nothing is cleared.
	let signedOut = false;
	const stop = nativeHost.onChange((sources) => (signedOut ||= hasSignedOut(sources, installId)));
	const cookies = await nativeHost.pull(installId, pairingSecret).finally(() => {
		stop();
		if (signedOut) throw new Error("That profile is not signed in to YouTube");
		assertOpen(epoch);
	});
	return linkSession(cookies, { source: "extension", installId, browser: source.browser, pairingKey });
}

/**
 * The extension holding the linked session reconnects on its own alarm, a minute or more after a
 * cold start, and until then the partition is what the last pull left. So the moment that install is
 * seen the cookies are pulled again and the renderer is told what that made of the session, since its
 * one `auth.state()` on mount has long since answered. Once per event that changes the linked row and
 * never for another browser's: a second install connecting is not this session changing.
 */
let lastLinkedSource: string | undefined;

async function resumeExtensionSession(sources: ExtensionSource[]) {
	let link: unknown;
	try {
		link = JSON.parse(await readFile(linkPath(), "utf8"));
		validateLinkedAccount(link);
	} catch {
		return;
	}
	if (link.source !== "extension") return;
	const source = sources.find((candidate) => candidate.installId === link.installId);
	const key = source && JSON.stringify(source);
	if (key === lastLinkedSource) return;
	lastLinkedSource = key;
	if (!source) return;
	refreshedAt = 0;
	await pushAuthState();
}

/**
 * The cookies a previous launch pulled are, once more than a few minutes old, the downgraded session
 * `refreshLinkedCookies` describes: every stream they mint is a 403. A play pressed before the
 * extension's alarm brings it back would fail on them, so until this launch's first pull a resolve
 * waits for the linked install, bounded to leave the renderer's 15-second start timeout room for the
 * resolve itself. A wait that runs out goes ahead on the old cookies, as it did before. Once one pull
 * has landed, a browser closed mid-session costs nothing here: the cookies it left are recent.
 */
const EXTENSION_WAIT_MS = 8000;

async function awaitExtensionSession() {
	if (extensionPulled) return;
	let link: unknown;
	try {
		link = JSON.parse(await readFile(linkPath(), "utf8"));
		validateLinkedAccount(link);
	} catch {
		return;
	}
	if (link.source !== "extension" || extensionGone(link.installId)) return;
	if (!(await nativeHost.waitFor(link.installId, EXTENSION_WAIT_MS))) return;
	// The connection's own pull (`resumeExtensionSession`) may not have started yet, and the stamp left
	// by the failed one at launch would otherwise send this resolve out on the old cookies.
	refreshedAt = 0;
}

/** The adapter speaks as the linked channel, or only as `candidate` while a switch checks that one. */
function createAdapter(candidate?: Identity) {
	const adapter = new YouTubeAdapter(
		resources,
		join(app.getPath("userData"), "youtube-cache"),
		cookieHeader,
		// Read per call rather than captured, so changing either in Settings reaches the next session
		// without rebuilding the adapter around it.
		async () => ({
			region: stateStore.snapshot.settings.region,
			restricted: stateStore.snapshot.settings.restricted,
			language: appLanguage(),
			accountIndex: (candidate ?? identity).authUser,
			pageId: (candidate ?? identity).pageId,
		}),
		(message) => void logger.write("warn", message)
	);
	// Floating on purpose: whatever asked for a new adapter must not wait on YouTube.
	void adapter.warm().catch((error: unknown) => {
		void logger.failure("InnerTube warm-up", error);
	});
	return adapter;
}

/**
 * Home's editions, read through whichever adapter speaks for the linked account when they are composed.
 * The key names everything a session is built for, so an edition is never shown to another account or
 * channel, or under another region, Restricted Mode or language. The login is in it because the browser
 * can sign in to someone else at the same index while Nixie is closed, and hashed because it is a cookie.
 */
function createHome() {
	return new HomeComposer({
		store: new HomeStore(app.getPath("userData")),
		sources: {
			query: (request) => youtube.query(request),
			related: (trackId) => youtube.related(trackId),
			releases: (artist) => youtube.releases(artist),
		},
		key: async () => {
			const login = loginOf(await cookieHeader());
			if (login === undefined) throw new Error("No session to compose for");
			const { region, restricted } = stateStore.snapshot.settings;
			const who = [createHash("sha256").update(login).digest("hex"), identity.authUser ?? 0, identity.pageId];
			return JSON.stringify([...who, region, restricted === true, appLanguage()]);
		},
		log: (step, error) => void logger.failure(step, error, "warn"),
	});
}

// The reason, never the message: a node fs or net error carries the failing path, which the log must
// not (AGENTS.md). `EADDRINUSE`, `EACCES` and the like are enough to say what went wrong.
function logHostFailure(step: string, error: unknown) {
	void logger.failure(`native host ${step}`, error);
}

/**
 * The pipe server the browser extension reaches through the native host. Non-fatal: a session that
 * came from a disk read needs none of it, and the extension path simply stays unavailable if the
 * listen fails. The server is assigned before the try so `connections()` and `pull()` answer even
 * when the listen did not, and it has to exist before the adapter's first warm-up, whose cookie
 * refresh asks it whether the linked browser is connected.
 */
async function listenNativeHost() {
	nativeHost = new NativeHostServer();
	try {
		await nativeHost.listen(app.getPath("userData"), [`chrome-extension://${EXTENSION_ID}/`]);
	} catch (error: unknown) {
		logHostFailure("listen", error);
	}
}

/**
 * The per-browser registration that points the host at the server. On Windows it is five sequential
 * `reg.exe` spawns, so it runs after the window and is not awaited. Both channels register the same
 * host name with different wrappers and tokens, so the last one started owns the browser's host and
 * the other's pulls fail: a development run therefore registers only when asked for (`NIXIE_LINK_DEV`)
 * and the packaged app always does, which is also the recovery, launching the packaged Nixie
 * re-registers it. The listen still happens in development, so connections can be observed.
 */
function registerHost() {
	if (process.env.VITE_DEV_SERVER_URL && !process.env.NIXIE_LINK_DEV) return;
	void registerNativeHost({
		platform: process.platform,
		userDataPath: app.getPath("userData"),
		// Inside an AppImage `process.execPath` is a per-run mount path that dies with the process, so
		// the wrapper written from it would be stale by the next launch. APPIMAGE is the stable path to
		// the image itself, and is set only there.
		executable: process.env.APPIMAGE ?? process.execPath,
		// Shipped outside the asar through `build.extraResources`, so the path is a real file the
		// Electron binary can run as Node. In development it is the repository copy.
		hostScript: app.isPackaged
			? join(process.resourcesPath, "native-host", "host.cjs")
			: join(app.getAppPath(), "electron", "native-host", "host.cjs"),
		extensionId: EXTENSION_ID,
		hostName: NATIVE_HOST_NAME,
	}).catch((error: unknown) => logHostFailure("registration", error));
}

const execFileAsync = promisify(execFile);
const browserIcons = new Map<string, Promise<string | undefined>>();

/**
 * The icon the user already has in their Dock, rather than a trademarked mark checked into this
 * repository. A bundle id finds the application wherever it was installed, which a guessed
 * `/Applications/<name>.app` does not.
 *
 * The map is keyed by browser name, not by profile, since every profile of a browser shows the
 * same icon, and it caches the in-flight promise rather than its settled value: `auth:browsers`
 * resolves every account through `Promise.all`, so two profiles of the same browser call in on
 * the same tick, and caching only the settled result would still spawn `mdfind` for both.
 *
 * The image is read with `createThumbnailFromPath` and never `app.getFileIcon`, which answers
 * every path with the same grey placeholder grid on this macOS: it asks IconServices for an icon
 * that is still loading and returns the stand-in rather than waiting, and a second call a few
 * seconds later gets the same one. QuickLook renders the bundle's real icon, and 64px is twice
 * the 32px the row draws, for a retina window.
 *
 * ponytail: Spotlight is the ceiling. An unindexed volume yields no path, which yields no icon,
 * and a row without one still names its account and still links it. Read the icon out of the
 * bundle directly if that ever stops being good enough.
 */
function browserIcon(browser: string) {
	const cached = browserIcons.get(browser);
	if (cached) return cached;
	// Spotlight is the whole lookup, so this is macOS and nothing else. Windows would want the browser's
	// registered executable out of the registry and Linux its `.desktop` entry and icon theme, two more
	// lookups for one 32px image; a row with no icon still names its account and still links it. This also
	// stops spawning a missing `/usr/bin/mdfind` once per browser on every `auth:browsers` call.
	const bundleId = process.platform === "darwin" ? BROWSER_BUNDLE_IDS[browser] : undefined;
	const icon = bundleId
		? execFileAsync("/usr/bin/mdfind", [`kMDItemCFBundleIdentifier == '${bundleId}'`])
				.then(({ stdout }) => stdout.split("\n")[0]?.trim())
				.then((path) => (path ? nativeImage.createThumbnailFromPath(path, { width: 64, height: 64 }) : undefined))
				.then((image) => image?.toDataURL())
				.catch(() => undefined)
		: Promise.resolve(undefined);
	browserIcons.set(browser, icon);
	return icon;
}

const { autoUpdater } = electronUpdater;

/**
 * The updater's whole state, held here rather than in the renderer: the check runs at startup and
 * the About tab is opened minutes later, so a page that only listened would show nothing at all
 * until something changed. It reads this once on mount and follows `update:state` after that.
 */
let updateState: UpdateState = { status: "unsupported" };

function setUpdateState(next: UpdateState) {
	updateState = next;
	mainWindow?.webContents.send("update:state", next);
}

/**
 * A music player is left running for days, so a check made only at startup is one most installs
 * never make twice. Six hours is slow enough to be free and fast enough that a release published
 * this morning is offered this afternoon.
 */
const UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * A development build has no feed and no signature, so it is told so once and never asks. Every
 * other state arrives from the events below, including the failures: `checkForUpdates` rejects and
 * emits `error` for the same failure, and the row reads the event.
 */
function configureUpdater() {
	if (!app.isPackaged) return;
	// On, so the only thing ever asked of the listener is the restart. It is also what makes "later"
	// free rather than a deferral: `autoInstallOnAppQuit` is electron-updater's default, so a build
	// downloaded and left alone installs itself the next time Nixie is quit, with no second prompt
	// and no second download.
	autoUpdater.autoDownload = true;
	// electron-updater's own logger writes the feed URL and the cache path it downloads into, which
	// is a filesystem path in a log this app promises not to write. Its failures go through
	// `LocalLogger` instead, one line naming the reason.
	autoUpdater.logger = null;
	autoUpdater.on("checking-for-update", () => setUpdateState({ status: "checking" }));
	autoUpdater.on("update-available", (info) => setUpdateState({ status: "available", version: info.version }));
	autoUpdater.on("update-not-available", () => setUpdateState({ status: "current" }));
	autoUpdater.on("download-progress", ({ percent }) =>
		// Spread, so the version the row is naming survives the progress ticks.
		setUpdateState({ ...updateState, status: "downloading", percent: Math.round(percent) })
	);
	autoUpdater.on("update-downloaded", (info) => setUpdateState({ status: "ready", version: info.version }));
	autoUpdater.on("error", (error: Error) => {
		void logger.failure("update check", error);
		setUpdateState({ status: "error" });
	});
	checkForUpdates();
	setInterval(checkForUpdates, UPDATE_INTERVAL_MS);
}

function checkForUpdates() {
	if (!app.isPackaged) {
		// Answered rather than ignored. The renderer puts the row in "checking" on the press rather than
		// on the answer, so a check that pushed nothing back would leave it there for good.
		setUpdateState({ status: "unsupported" });
		return;
	}
	setUpdateState({ status: "checking" });
	// Caught rather than surfaced: the `error` event has already put the reason on the row.
	void autoUpdater.checkForUpdates().catch(() => undefined);
}

function registerIpc() {
	handle("auth:state", async () => {
		const browser = await blockedLink();
		return browser ? ({ status: "data-refused", browser } satisfies AuthState) : authState();
	});
	handle("auth:browsers", async () => {
		const [accounts, blocked] = await Promise.all([
			listBrowserAccounts(app.getApplicationNameForProtocol("https://")),
			refusedBrowsers(),
		]);
		return {
			accounts: await Promise.all(
				accounts.map(async (account) => ({ ...account, icon: await browserIcon(account.browser) }))
			),
			blocked: await Promise.all(blocked.map(async (browser) => ({ browser, icon: await browserIcon(browser) }))),
		} satisfies BrowserList;
	});
	handle("auth:allow-browser", (_event, browser) => allowBrowser(browser));
	handle("auth:import-browser", (_event, account) => importFromBrowser(account).catch(readableError));
	handle("auth:choose-account", (_event, id) => chooseAccount(id).catch(readableError));
	handle("auth:switch-account", () =>
		switchAccount().catch(async (error: unknown) => {
			await logger.failure("account list", error, "warn");
			throw new Error("Accounts unavailable");
		})
	);
	handle("auth:extension-sources", () => nativeHost.connections());
	handle("auth:link-extension", (_event, installId, pairingSecret) =>
		importFromExtension(installId, pairingSecret).catch(readableError)
	);
	handle("auth:sign-out", async () => {
		await clearSession();
		await youtube.reset();
		youtube = createAdapter();
		return authState();
	});

	handle("music:query", async (_event, request) => {
		validateMusicQuery(request);
		try {
			const page = await youtube.query(request);
			if (request.type === "home" && !request.continuation && !page.items.length && !page.sections?.length)
				await logger.write("warn", "music:query home: empty response");
			return page;
		} catch (error) {
			await logger.failure(`music:query ${request.type}`, error);
			throw error;
		}
	});
	handle("music:command", (_event, request) => {
		validateMusicCommand(request);
		// Reporting a play is the one command the listener can switch off, and it is refused here rather
		// than merely left unsent: the setting is a promise about what leaves this machine, so it holds
		// wherever the call came from. An older state file states nothing, which reads as on.
		if (request.type === "history" && stateStore.snapshot.settings.reportHistory === false) {
			return Promise.resolve({ ok: true as const });
		}
		return youtube.command(request);
	});
	handle("music:rating", async (_event, trackId) => {
		if (typeof trackId !== "string" || !/^[\w-]{1,256}$/.test(trackId)) throw new TypeError("Invalid track ID");
		// The thumbs are worth less than the page they sit on, so an upstream re-layout stays quiet here
		// rather than rejecting into the renderer, where nothing could do anything about it either.
		try {
			return await youtube.rating(trackId);
		} catch (error) {
			await logger.failure("music:rating", error, "warn");
			return undefined;
		}
	});
	handle("music:account-settings", async () => {
		// One section of the settings page, so a failure costs that section and nothing else. The page
		// shows a link out to YouTube Music in its place.
		try {
			const settings = await youtube.accountSettings();
			if (!settings.length) await logger.write("warn", "music:account-settings: no supported settings in response");
			return settings;
		} catch (error) {
			await logger.failure("music:account-settings", error, "warn");
			return [];
		}
	});
	handle("music:device-queue", async () => {
		// Nobody asked for this one, so a failure is a missing offer and nothing on screen says so.
		try {
			await awaitExtensionSession();
			return await youtube.deviceQueue();
		} catch (error) {
			await logger.failure("music:device-queue", error, "warn");
			return undefined;
		}
	});
	handle("home:edition", () => home.edition());
	handle("home:discoveries-seen", (_event, page) => {
		if (!Number.isInteger(page)) throw new TypeError("Invalid page of discoveries");
		return home.discoveriesSeen(page as number);
	});
	handle("player:resolve", async (_event, trackId, quality) => {
		if (typeof trackId !== "string" || !/^[\w-]{1,256}$/.test(trackId)) throw new TypeError("Invalid track ID");
		if (!["low", "normal", "high"].includes(String(quality))) throw new TypeError("Invalid audio quality");
		await awaitExtensionSession();
		const result = await youtube.resolve(trackId, quality as AudioQuality);
		if ("unavailable" in result) return { unavailable: result.unavailable };
		return { url: result.url, fingerprint: result.fingerprint, integratedLufs: result.integratedLufs };
	});
	ipcMain.on("player:position", (_event, positionSeconds) => stateStore.setPlaybackPosition(positionSeconds));
	handle("player:notify", (_event, track) => {
		validateTrack(track);
		return notifyTrackChange(track);
	});
	handle("player:notify-refused", () => notificationsRefused);

	handle("local:load", () => stateStore.snapshot);
	handle("local:save", async (_event, value) => {
		validateState(value);
		await stateStore.save(value);
		// The stored theme decides the overlay's colours, and it is written through here, so this is where
		// the window controls follow a theme change. A no-op on macOS.
		syncTitleBarOverlay();
		// The language is written through here too, and the menu is built in it.
		installMenu();
	});
	handle("local:clear", async (_event, selection) => {
		if (!["session", "all"].includes(String(selection))) throw new TypeError("Invalid clear selection");
		if (selection === "all") {
			void clearSession();
			void youtube.reset();
		}
		return stateStore.clear(selection as "session" | "all");
	});
	handle("local:document", async (_event, name) => {
		validateDocumentName(name);
		// Joined onto the app path, never onto anything the renderer sent: the name indexes a fixed set.
		return readFile(join(app.getAppPath(), name), "utf8");
	});
	handle("local:export-diagnostics", exportDiagnostics);

	handle("update:state", () => updateState);
	handle("update:check", () => checkForUpdates());
	// `quitAndInstall` closes every window first and only calls `app.quit()` once they are all gone,
	// which is the reverse of every other quit here: `before-quit` has not run, so `quitting` is still
	// false when the window's `close` handler sees it, and the window is hidden rather than destroyed.
	// The app then never quits and the installer never runs, which reads as the button doing nothing.
	// So the quit is declared here, and the session saved here too: `before-quit` refuses the first
	// quit to save, and the one Electron raises for the installer must not be refused.
	handle("update:install", async () => {
		quitting = true;
		// ponytail: a save that fails must not hold back an update that is already downloaded.
		await stateStore.save(stateStore.snapshot).catch(() => {});
		stateSavedBeforeQuit = true;
		autoUpdater.quitAndInstall();
	});

	// A fixed pane, never a URL the renderer names. macOS lists a browser there, switched off, under the
	// app it refused. Full Disk Access has no link of its own any more: macOS 27.3 dropped its anchor.
	handle("app:privacy-settings", async () => {
		if (process.platform !== "darwin") return;
		await shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders");
	});
	// macOS may apply a permission switched on in System Settings only to a process started after it, so
	// the permission screen restarts rather than checking again. `app.exit` skips `before-quit`, so the session is saved here.
	handle("app:relaunch", async () => {
		await stateStore.save(stateStore.snapshot).catch(() => {});
		app.relaunch();
		app.exit(0);
	});
	handle("app:info", appInfo);
	handle("local:diagnostics", buildDiagnosticReport);
	handle("local:report-issue", async () => {
		const report = await buildDiagnosticReport();
		await clipboard.writeText(report);
		await shell.openExternal(diagnosticIssueUrl(report));
	});
	handle("local:renderer-error", (_event, kind, error) => {
		if (kind !== "error" && kind !== "unhandledrejection" && kind !== "react" && kind !== "playback")
			throw new TypeError("Invalid diagnostic event");
		return logger.failure(`renderer ${kind}`, error);
	});
}

function appInfo() {
	return {
		version: app.getVersion(),
		electron: process.versions.electron,
		chrome: process.versions.chrome,
		os: `${OS_NAMES[process.platform] ?? process.platform} ${release()}`,
		arch: process.arch,
	};
}

async function buildDiagnosticReport() {
	let connection = "none";
	try {
		const link: unknown = JSON.parse(await readFile(linkPath(), "utf8"));
		validateLinkedAccount(link);
		connection = `${link.source ?? "browser"} / ${Object.hasOwn(BROWSER_BUNDLE_IDS, link.browser) ? link.browser : "other"}`;
	} catch {
		// No profile identifiers or pairing data enter the report, including on a failed read.
	}
	const details = `Build: ${app.isPackaged ? "packaged" : "development"}; language: ${appLanguage()}; connection: ${connection}`;
	return diagnosticReport(appInfo(), details, await logger.recent());
}

async function exportDiagnostics() {
	const result = await dialog.showSaveDialog(mainWindow!, {
		defaultPath: `nixie-diagnostics-${new Date().toISOString().slice(0, 10)}.log`,
		filters: [{ name: "Log", extensions: ["log"] }],
	});
	if (result.canceled || !result.filePath) return;
	await writeFile(result.filePath, await buildDiagnosticReport(), { mode: 0o600 });
}

function registerAppProtocol() {
	protocol.handle("nixie", async (request) => {
		const url = new URL(request.url);
		if (url.host !== "app") return new Response("Not found", { status: 404 });
		const segments = url.pathname.split("/").filter(Boolean);
		if (segments[0] === "media" && segments[1]) return resources.handleMedia(request, segments[1]);
		if (segments[0] === "artwork" && segments[1]) return resources.handleArtwork(request, segments[1]);
		if (segments[0] === "lyrics") return lyrics.query(url.searchParams);

		const root = resolve(app.getAppPath(), "dist");
		const pathname = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
		const filePath = resolve(root, pathname);
		const relativePath = relative(root, filePath);
		// `isAbsolute` is the Windows half of this test: `relative` returns the target itself when the two
		// paths sit on different drives, so `nixie://app/C:/Windows/win.ini` produced a relative path that
		// started with neither `..` nor the root and was served. Inert on macOS and Linux.
		if (!relativePath || relativePath.startsWith(`..${sep}`) || relativePath === ".." || isAbsolute(relativePath)) {
			return new Response("Bad request", { status: 400 });
		}
		const response = await net.fetch(pathToFileURL(filePath).toString());
		const headers = new Headers(response.headers);
		headers.set("content-security-policy", csp);
		return new Response(response.body, { status: response.status, headers });
	});
}

/** The language the app is drawn in, and the one upstream is asked to answer in. */
function appLanguage() {
	return resolveLanguage(stateStore.snapshot.settings.language, app.getPreferredSystemLanguages());
}

/**
 * A sign-in failure in the reader's language. Every path throws fixed English, which the log writes and
 * `DATA_ACCESS_REFUSED` is compared by, so it is translated here on the way out to the sign-in view and
 * nowhere earlier: the English dictionary holds the same strings, which is how a message finds its key.
 */
function readableError(error: unknown): never {
	const english = messagesFor("en").main.errors;
	const key = (Object.keys(english) as (keyof typeof english)[]).find(
		(candidate) => error instanceof Error && english[candidate] === error.message
	);
	throw key ? new Error(messagesFor(appLanguage()).main.errors[key]) : error;
}

function installMenu() {
	const m = messagesFor(appLanguage());
	const send = (type: "play" | "pause" | "next" | "previous") =>
		mainWindow?.webContents.send("player:media-command", { type });
	// Off macOS every role in this template is either inert (hide, unhide) or already delivered by
	// Chromium without a menu at all (copy, paste, select all), and what is left would be drawn as a
	// menu bar inside a window whose whole point is that it has no chrome. The two playback accelerators
	// move into the renderer (`app-shell.tsx`), which is also the only place that can tell a text field
	// from the transport.
	if (process.platform !== "darwin") return Menu.setApplicationMenu(null);
	Menu.setApplicationMenu(
		Menu.buildFromTemplate([
			{
				label: APP_NAME,
				submenu: [
					{ role: "about" },
					{ type: "separator" },
					{ label: m.main.exportDiagnostics, click: () => void exportDiagnostics() },
					{ type: "separator" },
					// Cmd+H, Cmd+Alt+H: macOS only delivers them when the app menu carries these roles, so
					// without them the standard hide shortcuts silently do nothing.
					{ role: "hide" },
					{ role: "hideOthers" },
					{ role: "unhide" },
					{ type: "separator" },
					{ role: "quit" },
				],
			},
			// Without this menu macOS never delivers Cmd+A/C/V/X/Z to the renderer, so every text
			// field in the app loses select-all, copy, paste, and undo.
			{ role: "editMenu" },
			{
				label: m.main.playback,
				submenu: [
					// No Space accelerator: a menu accelerator swallows the key before the page sees it, so
					// the renderer owns Space and toggles with it instead of forcing a reload-and-play.
					{ label: m.common.play, click: () => send("play") },
					{ label: m.common.pause, click: () => send("pause") },
					{ label: m.common.next, accelerator: "CmdOrCtrl+Right", click: () => send("next") },
					{ label: m.common.previous, accelerator: "CmdOrCtrl+Left", click: () => send("previous") },
				],
			},
			{
				role: "viewMenu",
				submenu: [
					{ role: "resetZoom" },
					{ role: "zoomIn" },
					{ role: "zoomOut" },
					{ type: "separator" },
					{ role: "togglefullscreen" },
				],
			},
			// The stock macOS window menu has no Close, so Cmd+W did nothing. Close goes through the
			// window's `close` handler, which hides rather than destroys, like every macOS music player.
			{
				role: "windowMenu",
				submenu: [
					{ role: "minimize" },
					{ role: "zoom" },
					{ type: "separator" },
					{ role: "close" },
					{ type: "separator" },
					{ role: "front" },
				],
			},
		])
	);
}

// Off macOS there is no menu to carry accelerators, so the window's standard keys are read here, before
// the page sees them: F11 toggles full screen and Ctrl+Plus, Minus and 0 zoom, matching the macOS View
// menu. Ctrl+W and Ctrl+Q are Linux only (GNOME and KDE convention); Windows closes with Alt+F4, and a
// Ctrl+W there would quit the player on a key meant for closing a tab. The window manager keeps the rest.
function installWindowKeys(window: BrowserWindow) {
	if (process.platform === "darwin") return;
	window.webContents.on("before-input-event", (event, input) => {
		if (input.type !== "keyDown") return;
		const contents = window.webContents;
		const key = input.key.toLowerCase();
		const control = input.control && !input.alt && !input.meta;
		const linux = process.platform === "linux";
		if (input.key === "F11" && !input.control && !input.alt) window.setFullScreen(!window.isFullScreen());
		else if (linux && control && !input.shift && key === "w") window.close();
		else if (linux && control && !input.shift && key === "q") app.quit();
		else if (control && (key === "=" || key === "+")) contents.setZoomLevel(contents.getZoomLevel() + 0.5);
		else if (control && (key === "-" || key === "_")) contents.setZoomLevel(contents.getZoomLevel() - 0.5);
		else if (control && key === "0") contents.setZoomLevel(0);
		else return;
		event.preventDefault();
	});
}

async function verifyRestrictedEvaluator() {
	const result = await evaluateRestricted({ output: 'return { value: "gate" };' }, {});
	if (typeof result !== "object" || result === null || !("value" in result) || result.value !== "gate") {
		throw new Error("Restricted evaluator returned an invalid result");
	}
}

// Off macOS the window controls are drawn back into the page by the overlay, which Chromium paints
// rather than the renderer, so it cannot read a CSS variable. `height` is the header row (`3.5rem` in
// `app-shell.tsx`), and the two colour pairs are `--background`/`--foreground` from `src/styles.css`:
// change one and change the other.
const TITLE_BAR = {
	height: 56,
	dark: { color: "#0f0f0f", symbolColor: "#f1f1f1" },
	light: { color: "#ffffff", symbolColor: "#0f0f0f" },
};

function darkAppearance() {
	const theme = stateStore.snapshot.settings.theme;
	return theme === "system" ? nativeTheme.shouldUseDarkColors : theme === "dark";
}

// Windows and Linux only: macOS draws its own traffic lights and has no overlay to restyle.
function syncTitleBarOverlay() {
	if (process.platform === "darwin" || !mainWindow || mainWindow.isDestroyed()) return;
	const palette = darkAppearance() ? TITLE_BAR.dark : TITLE_BAR.light;
	mainWindow.setTitleBarOverlay({ ...palette, height: TITLE_BAR.height });
}

async function createWindow() {
	const saved = stateStore.snapshot.windowBounds;
	// What the window is painted with until the renderer's first frame lands. It is the stored theme's
	// own `--background` from `src/styles.css`, so a light window never opens on a dark rectangle: a
	// colour fixed at one appearance is the flash the renderer's synchronous paint cannot reach.
	const dark = darkAppearance();
	mainWindow = new BrowserWindow({
		title: APP_NAME,
		width: saved?.width ?? 1440,
		height: saved?.height ?? 900,
		x: saved?.x,
		y: saved?.y,
		minWidth: 1040,
		minHeight: 680,
		show: false,
		// "hiddenInset" insets the traffic lights that the top bar's leading padding clears. Off macOS the
		// title bar is hidden and the controls are drawn back into the page by the overlay, which keeps the
		// native frame: `frame: false` would lose the resize borders, the maximize geometry and the snap
		// layouts, and have to reimplement all three.
		titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "hidden",
		...(process.platform === "darwin"
			? {}
			: { titleBarOverlay: { ...(dark ? TITLE_BAR.dark : TITLE_BAR.light), height: TITLE_BAR.height } }),
		// The window and taskbar icon. A packaged build carries it in the executable itself, and macOS
		// draws its dock icon through `app.dock.setIcon`, so this is the development window on Windows and
		// Linux, which would otherwise wear the stock Electron mark. `scripts/dev-app-name.mjs` is the
		// macOS counterpart and is a no-op off it.
		...(process.env.VITE_DEV_SERVER_URL && process.platform !== "darwin"
			? { icon: join(app.getAppPath(), "build", "icon-dev.png") }
			: {}),
		backgroundColor: dark ? "#0f0f0f" : "#ffffff",
		webPreferences: {
			preload: join(import.meta.dirname, "../preload/preload.mjs"),
			sandbox: true,
			contextIsolation: true,
			nodeIntegration: false,
			webSecurity: true,
			// Chromium throttles a hidden page's timers to one a second, and the gapless handoff in
			// `audio-engine.ts` is a timer armed against the end of the current track. A minimised
			// window is the normal state for a music player, so throttled it would gap every join.
			backgroundThrottling: false,
		},
	});
	// The taskbar and Alt-Tab show the window's title, and the page's own `<title>` would replace it.
	mainWindow.on("page-title-updated", (event) => event.preventDefault());
	// Everything is refused but putting a share link on the clipboard, which is the one thing the
	// renderer asks the platform for and only ever after the click that asked for it. Reading the
	// clipboard is a separate permission and stays refused.
	mainWindow.webContents.session.setPermissionRequestHandler((_webContents, permission, callback) =>
		callback(permission === "clipboard-sanitized-write")
	);
	mainWindow.webContents.setWindowOpenHandler(({ url }) => {
		const target = new URL(url);
		if (target.protocol === "https:" && externalHosts.has(target.hostname)) void shell.openExternal(url);
		return { action: "deny" };
	});
	mainWindow.webContents.on("render-process-gone", (_event, details) => {
		void logger.write("error", `renderer process stopped: exit code ${details.exitCode}`);
	});
	mainWindow.webContents.on("did-fail-load", (_event, code, _description, _url, isMainFrame) => {
		if (isMainFrame && code !== -3) void logger.write("error", `renderer load failed: code ${code}`);
	});
	const gestureWindow = mainWindow;
	const sendGesture = (gesture: ScrollGesture) => {
		if (!gestureWindow.isDestroyed() && !gestureWindow.webContents.isDestroyed())
			gestureWindow.webContents.send("app:scroll-gesture", gesture);
	};
	if (process.platform === "darwin") {
		// Electron's input-event omits AppKit's contact and momentum phases. Read them
		// locally, for this window only, without global input monitoring or permissions.
		const native: {
			start(
				handle: Buffer,
				listener: (sample: NonNullable<ScrollGesture["sample"]> & Pick<ScrollGesture, "phase">) => void
			): void;
			stop(): void;
		} = createRequire(import.meta.url)(join(app.getAppPath(), "dist-native/scroll-gesture.node"));
		native.start(gestureWindow.getNativeWindowHandle(), ({ phase, ...sample }) => {
			const zoom = gestureWindow.webContents.getZoomFactor();
			sendGesture({
				phase,
				sample: {
					...sample,
					x: sample.x / zoom,
					y: sample.y / zoom,
					deltaX: sample.deltaX / zoom,
					deltaY: sample.deltaY / zoom,
				},
			});
		});
		gestureWindow.once("closed", () => native.stop());
	} else {
		gestureWindow.webContents.on("input-event", (_event, input) => {
			switch (input.type) {
				case "gestureScrollBegin":
					sendGesture({ phase: "begin" });
					break;
				case "gestureScrollEnd":
				case "gestureFlingStart":
					sendGesture({ phase: "end" });
					break;
				case "gestureFlingCancel":
					sendGesture({ phase: "cancel" });
					break;
			}
		});
	}
	gestureWindow.on("blur", () => sendGesture({ phase: "cancel" }));
	mainWindow.webContents.on("will-navigate", (event, url) => {
		const current = mainWindow?.webContents.getURL();
		if (!current || new URL(url).origin !== new URL(current).origin) event.preventDefault();
	});
	installWindowKeys(mainWindow);
	mainWindow.once("ready-to-show", () => mainWindow?.show());
	mainWindow.on("close", (event) => {
		const bounds = mainWindow?.getBounds();
		if (bounds) {
			const state: PersistedState = stateStore.snapshot;
			state.windowBounds = bounds;
			void stateStore.save(state);
		}
		// The audio engine, the queue and the whole session live in the renderer, so destroying the
		// window on macOS stops the music and the next Dock click loads the app from nothing. The
		// close button hides it instead, which is what every macOS music player does, and `quitting`
		// is what still lets Cmd-Q and the Dock's Quit through.
		if (process.platform === "darwin" && !quitting) {
			event.preventDefault();
			mainWindow?.hide();
		}
	});
	if (process.env.VITE_DEV_SERVER_URL) await mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
	else await mainWindow.loadURL("nixie://app/");
}

void app
	.whenReady()
	.then(async () => {
		// The menu roles (About, Hide, Quit) and Linux notifications read the name from here on. See
		// `STORAGE_NAME` for why it cannot be set any earlier.
		app.setName(APP_NAME);
		// Loading it is what installs it. Before the first window, since the first track must not be ahead of it.
		if (process.platform === "darwin")
			createRequire(import.meta.url)(join(app.getAppPath(), "dist-native/now-playing.node"));
		// Packaged builds get `build/icon.icns` from electron-builder, but development runs the stock
		// Electron binary, which brings its own dock icon along. It gets the blue mark rather than the
		// red one, so a development window is never mistaken for the installed app beside it.
		// ponytail: a missing dev mark is cosmetic, it must not take the startup chain down with it.
		if (process.env.VITE_DEV_SERVER_URL)
			try {
				app.dock?.setIcon(join(app.getAppPath(), "build/icon-dev.png"));
			} catch {}
		await mkdir(app.getPath("userData"), { recursive: true });
		// An install that predates the removal of offline downloads still holds the audio files it
		// saved, and nothing left in the app can play them or list them. Removing them here is the
		// whole of the migration: `StateStore.load` drops the records that named them.
		// ponytail: unconditional, since a directory that is not there costs one failed unlink.
		void rm(join(app.getPath("userData"), "downloads"), { recursive: true, force: true });
		stateStore = new StateStore(app.getPath("userData"));
		logger = new LocalLogger(app.getPath("userData"));
		await logger.write("info", `Application starting: ${app.getVersion()}; ${process.platform}; ${process.arch}`);
		process.on("unhandledRejection", (error) => {
			void logger.failure("main unhandled rejection", error);
		});
		// Observe fatal errors without changing Node's exit behavior.
		process.on("uncaughtExceptionMonitor", (error) => {
			void logger.failure("main uncaught exception", error);
		});
		Parser.setParserErrorHandler((error) =>
			onParserError(error, (message) => {
				void logger.write("warn", message);
			})
		);
		await stateStore.load();
		configureRestrictedEvaluator();
		// Before the adapter: its warm-up refreshes the cookies, and the refresh asks the host server.
		await listenNativeHost();
		// Before the adapter too: that refresh drops the editions of a session that is gone.
		home = createHome();
		youtube = createAdapter();
		// Before the window too, so a browser connecting while the page loads is not missed: the push
		// below is guarded and the renderer's own `auth.state()` on mount reads what the refresh left.
		nativeHost.onChange((sources) => {
			if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("auth:extension-sources", sources);
			endSignInOf(sources);
			void resumeExtensionSession(sources);
		});
		registerAppProtocol();
		await verifyRestrictedEvaluator();
		registerIpc();
		installMenu();
		await createWindow();
		registerHost();
		// After the window, so the first state reaches a renderer that exists, and not awaited: a
		// GitHub that cannot be reached must not hold up the app it is checking.
		configureUpdater();
		await logger.write("info", "Application started");
		app.on("activate", () => {
			if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
			else void createWindow();
		});
		// Only while the stored theme is `system`: the OS appearance changing then flips the overlay's
		// colours, which nothing else in the app is listening for. A no-op on macOS.
		nativeTheme.on("updated", syncTitleBarOverlay);
	})
	.catch((error: unknown) => {
		void logger?.failure("Application startup", error);
		// The store may be what failed to load, so an unread setting falls back to the system's languages.
		const m = messagesFor(
			resolveLanguage(stateStore?.snapshot.settings.language, app.getPreferredSystemLanguages())
		).main;
		dialog.showErrorBox(m.startupFailed, error instanceof Error ? error.message : m.unknownStartupError);
		app.quit();
	});

app.on("window-all-closed", () => {
	if (process.platform !== "darwin") app.quit();
});

// A second launch on Windows or Linux hands its lock to the instance that holds it rather than opening
// a second window on the same data path. macOS never reaches here, since LaunchServices refuses the
// second copy before it starts.
app.on("second-instance", () => {
	if (!mainWindow || mainWindow.isDestroyed()) return;
	if (mainWindow.isMinimized()) mainWindow.restore();
	mainWindow.show();
	mainWindow.focus();
});

let stateSavedBeforeQuit = false;
app.on("before-quit", (event) => {
	// Set before the early return, since the second pass through here is the one that reaches the
	// window's `close` handler, which refuses to be destroyed until this says a quit is under way.
	quitting = true;
	// Removes the unix socket file so the next launch does not have to reclaim a stale one. Idempotent,
	// so the second pass through here is harmless.
	if (nativeHost) void nativeHost.close().catch(() => undefined);
	if (stateSavedBeforeQuit || !stateStore) return;
	event.preventDefault();
	void stateStore.save(stateStore.snapshot).finally(() => {
		stateSavedBeforeQuit = true;
		app.quit();
	});
});
