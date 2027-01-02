import { contextBridge, ipcRenderer } from "electron";
import type {
	AudioQuality,
	AuthState,
	BrowserAccount,
	BundledDocument,
	ExtensionSource,
	MediaCommand,
	MusicCommand,
	MusicQuery,
	NixieBridge,
	NixiePlatform,
	PersistedState,
	ScrollGesture,
	Track,
	UpdateState,
} from "../src/shared/contracts";

// The sandboxed preload gets Electron's polyfilled `process`, which carries `platform`. Anything that
// is not one of the two named platforms is treated as Linux, whose chrome the app draws.
const platform: NixiePlatform =
	process.platform === "darwin" || process.platform === "win32" ? process.platform : "linux";

let mediaCommandListener: ((command: MediaCommand) => void) | undefined;
const pendingMediaCommands: MediaCommand[] = [];
const dispatchMediaCommand = (command: MediaCommand) =>
	mediaCommandListener ? mediaCommandListener(command) : pendingMediaCommands.push(command);

ipcRenderer.on("player:media-command", (_event, command: MediaCommand) => dispatchMediaCommand(command));

window.addEventListener(
	"keydown",
	(event) => {
		if (event.key !== " " || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
		const target = event.target as HTMLElement | null;
		// A slider's thumb is a hidden range input that takes focus on click, and space types nothing into it,
		// so exempting it is what keeps a seek from silencing the toggle until something else is clicked.
		const typing =
			target?.isContentEditable ||
			(["INPUT", "TEXTAREA", "SELECT"].includes(target?.tagName ?? "") &&
				(target as HTMLInputElement | null)?.type !== "range");
		if (typing) return;
		// Space is the transport control and nothing else, everywhere outside a text field. This runs in
		// the capture phase on `window`, ahead of every listener in the page, so `stopPropagation` is
		// what keeps the key away from whatever happens to hold focus: a menu trigger left focused by a
		// menu that has just closed reopened it on Space instead of pausing, and any button, menu item
		// or select would do the same. `preventDefault` is the other half, since native button
		// activation fires on keyup rather than through a listener.
		event.preventDefault();
		event.stopPropagation();
		dispatchMediaCommand({ type: "toggle" });
	},
	true
);

const bridge: NixieBridge = {
	auth: {
		state: () => ipcRenderer.invoke("auth:state"),
		browsers: () => ipcRenderer.invoke("auth:browsers"),
		allowBrowser: (browser: string) => ipcRenderer.invoke("auth:allow-browser", browser),
		importFromBrowser: (account: BrowserAccount) => ipcRenderer.invoke("auth:import-browser", account),
		chooseAccount: (id: string) => ipcRenderer.invoke("auth:choose-account", id),
		switchAccount: () => ipcRenderer.invoke("auth:switch-account"),
		signOut: () => ipcRenderer.invoke("auth:sign-out"),
		extensionSources: () => ipcRenderer.invoke("auth:extension-sources"),
		linkExtension: (installId: string, pairingSecret: string) =>
			ipcRenderer.invoke("auth:link-extension", installId, pairingSecret),
		onExtensionSources: (listener: (sources: ExtensionSource[]) => void) => {
			const handler = (_event: unknown, sources: ExtensionSource[]) => listener(sources);
			ipcRenderer.on("auth:extension-sources", handler);
			return () => ipcRenderer.off("auth:extension-sources", handler);
		},
		onAuthState: (listener: (state: AuthState) => void) => {
			const handler = (_event: unknown, state: AuthState) => listener(state);
			ipcRenderer.on("auth:state", handler);
			return () => ipcRenderer.off("auth:state", handler);
		},
	},
	music: {
		query: (request: MusicQuery) => ipcRenderer.invoke("music:query", request),
		command: (request: MusicCommand) => ipcRenderer.invoke("music:command", request),
		rating: (trackId: string) => ipcRenderer.invoke("music:rating", trackId),
		accountSettings: () => ipcRenderer.invoke("music:account-settings"),
		deviceQueue: () => ipcRenderer.invoke("music:device-queue"),
	},
	home: {
		edition: () => ipcRenderer.invoke("home:edition"),
		discoveriesSeen: (page) => ipcRenderer.invoke("home:discoveries-seen", page),
	},
	player: {
		resolve: (trackId: string, quality: AudioQuality) => ipcRenderer.invoke("player:resolve", trackId, quality),
		onMediaCommand: (listener: (command: MediaCommand) => void) => {
			mediaCommandListener = listener;
			pendingMediaCommands.splice(0).forEach(listener);
			return () => {
				if (mediaCommandListener === listener) mediaCommandListener = undefined;
			};
		},
		position: (positionSeconds: number) => ipcRenderer.send("player:position", positionSeconds),
		notify: (track: Track) => ipcRenderer.invoke("player:notify", track),
		notifyRefused: () => ipcRenderer.invoke("player:notify-refused"),
	},
	local: {
		load: () => ipcRenderer.invoke("local:load"),
		save: (state: PersistedState) => ipcRenderer.invoke("local:save", state),
		clear: (selection) => ipcRenderer.invoke("local:clear", selection),
		exportDiagnostics: () => ipcRenderer.invoke("local:export-diagnostics"),
		diagnostics: () => ipcRenderer.invoke("local:diagnostics"),
		reportIssue: () => ipcRenderer.invoke("local:report-issue"),
		rendererError: (kind, error) => ipcRenderer.invoke("local:renderer-error", kind, error),
		document: (name: BundledDocument) => ipcRenderer.invoke("local:document", name),
	},
	app: {
		info: () => ipcRenderer.invoke("app:info"),
		platform,
		openPrivacySettings: () => ipcRenderer.invoke("app:privacy-settings"),
		relaunch: () => ipcRenderer.invoke("app:relaunch"),
		onScrollGesture: (listener) => {
			const handler = (_event: unknown, gesture: ScrollGesture) => listener(gesture);
			ipcRenderer.on("app:scroll-gesture", handler);
			return () => ipcRenderer.off("app:scroll-gesture", handler);
		},
	},
	update: {
		state: () => ipcRenderer.invoke("update:state"),
		check: () => ipcRenderer.invoke("update:check"),
		install: () => ipcRenderer.invoke("update:install"),
		onState: (listener: (state: UpdateState) => void) => {
			const handler = (_event: unknown, state: UpdateState) => listener(state);
			ipcRenderer.on("update:state", handler);
			return () => ipcRenderer.off("update:state", handler);
		},
	},
};

contextBridge.exposeInMainWorld("nixie", bridge);
