import type { AccountSetting, AccountSettingKey } from "./account-settings";
import type { LanguageSetting } from "./i18n";

/** Contact samples use one ordered stream so release cannot overtake the final delta. */
export interface ScrollGesture {
	phase: "begin" | "update" | "end" | "cancel";
	/** Available on macOS, before Chromium adds momentum or delays scroll end. */
	sample?: { deltaX: number; deltaY: number; at: number; x: number; y: number };
}

export type { AccountSetting, AccountSettingKey };

export type RemoteId = string;

/** The three platforms Nixie runs on. Anything else is treated as Linux, whose chrome it draws. */
export type NixiePlatform = "darwin" | "win32" | "linux";

/**
 * A queue upstream already built and named in a button of its own: an artist's shuffled mix, or its
 * radio. Replayed exactly as it arrived rather than derived, since the shuffle is upstream's own
 * order and `params` is opaque. Public ids, no credential.
 */
export interface WatchTarget {
	id: RemoteId;
	playlistId: RemoteId;
	params?: string;
}

export interface Artist {
	id: RemoteId;
	name: string;
	/** Only an artist page's own header carries one. A row that merely names an artist does not. */
	description?: string;
	artworkUrl?: string;
	/** The wide image behind an artist page's header. Only that header carries one. */
	bannerUrl?: string;
	/** What its header's own Shuffle and Mix buttons play. Only an artist page's header carries them. */
	shuffle?: WatchTarget;
	radio?: WatchTarget;
	/** Its place in the chart it was listed in. Only a chart row states one. */
	rank?: number;
	/**
	 * The line under the name on YouTube Music: monthly listeners where upstream knows one, subscribers
	 * where it does not. Localised and already abbreviated ("806K monthly listeners"), so it is only
	 * ever shown, never compared.
	 */
	listeners?: string;
}

export interface Album {
	id: RemoteId;
	title: string;
	artists: Artist[];
	year?: string;
	artworkUrl?: string;
	trackCount?: number;
	/** How upstream labels the release: "Album", "Single", "EP". Localised, so it is only ever shown. */
	kind?: string;
	explicit?: boolean;
}

export interface Track {
	id: RemoteId;
	title: string;
	artists: Artist[];
	album?: Album;
	/**
	 * The release the row points at without naming it, which is all a search result states about its
	 * album: enough to open it, never enough to print it. Set only when `album` is not.
	 */
	albumId?: RemoteId;
	durationSeconds: number;
	artworkUrl?: string;
	explicit?: boolean;
	/** How often it has been played, worded and abbreviated by upstream ("96M plays"). Localised. */
	plays?: string;
	/**
	 * Its place in the chart it was listed in. Upstream states it, rather than it being the row's
	 * position: a row of a kind that has no entity here is dropped on the way, and counting the
	 * survivors off then renumbers everything under the first one dropped.
	 */
	rank?: number;
	/**
	 * A podcast episode rather than a song. It plays through the same audio path, and it is still a
	 * `Track` because everything that plays, queues and persists is keyed on the video id alone; the
	 * flag is what keeps music-only controls (thumbs, lyrics, a music radio) off it.
	 */
	episode?: true;
	/** The show an episode belongs to, where its title links. A browse id (`MPSP…`), opened as a playlist. */
	show?: { id: RemoteId; title: string };
	/** An episode's summary, as upstream states it. */
	description?: string;
	/** How long ago an episode came out ("19h ago"), upstream's own words. Only ever shown. */
	published?: string;
	/**
	 * Upstream greys the row out: it will not play for this account (pulled from the region, removed).
	 * A track refused at play time is marked in the renderer instead (`src/lib/unavailable.ts`).
	 */
	unavailable?: true;
}

export interface Playlist {
	id: RemoteId;
	title: string;
	description?: string;
	artworkUrl?: string;
	author?: string;
	itemCount?: number;
	/** Only ever known for a playlist the account owns: upstream tells nobody else. */
	privacy?: PlaylistPrivacy;
	/** Pinned to the top of the library, which upstream lists first. */
	pinned?: boolean;
}

export interface PlaylistItem {
	/**
	 * The row rather than the song in it, which is what removing and reordering address: one playlist
	 * holds the same song twice and only a position tells the copies apart. Upstream states it for a
	 * playlist the account can edit and for no other, so a row without one can be listed and played
	 * and never moved or removed.
	 */
	itemId?: RemoteId;
	track: Track;
}

export interface MusicSection<T> {
	title: string;
	strapline?: string;
	artworkUrl?: string;
	itemsPerColumn?: number;
	/** How the shelf is drawn. Absent reads as "cards". */
	layout?: "cards" | "ranked";
	/** Where the shelf's own "More" leads, when upstream states one. */
	more?: BrowseTarget;
	items: T[];
}

export interface BrowseTarget {
	/** The upstream action label, for example "More" or "Moods & genres". */
	label: string;
	/** The title to show after following the target. */
	title: string;
	browseId: RemoteId;
	/** Opaque upstream browse parameters. Pass through unchanged. */
	params?: string;
	destination: "explore" | "playlist";
	/** Only a region picker states this, on the option the page it belongs to already answers. */
	selected?: boolean;
}

export type ExploreSection =
	| {
			type: "navigation";
			title: string;
			layout: "moods" | "genres";
			items: BrowseTarget[];
			more?: BrowseTarget;
	  }
	/** The same shelf home reads, which is why it is the same type. Explore always states its layout. */
	| (MusicSection<MusicEntity> & { type: "media"; layout: "cards" | "ranked" });

export interface ExploreData {
	/** What the page calls itself, when the response names it. A destination is not always titled. */
	title?: string;
	shortcuts: BrowseTarget[];
	sections: ExploreSection[];
	/** A chart's own region picker. Each option is a browse of its own, so each is a target. */
	regions?: BrowseTarget[];
}

/**
 * A mood or genre chip over the home feed. `token` is minted in main and means nothing outside it:
 * the browse parameters behind it never leave that process. The chip a response already answers
 * states no token, since it is where the feed already is.
 */
export interface FeedFilter {
	label: string;
	token?: string;
	selected?: boolean;
}

export interface Page<T> {
	items: T[];
	sections?: MusicSection<T>[];
	/** Home's chips. A first or filtered page carries them, a continuation page does not. */
	filters?: FeedFilter[];
	explore?: ExploreData;
	continuation?: string;
}

/** One of the supermixes the large card of Home switches between. */
export interface HomeSupermix {
	mood: "all" | "energy" | "relax" | "party";
	playlist: Playlist;
}

/** An artist suggested because it is close to one the account plays, which `near` names. */
export interface SimilarArtist {
	artist: Artist;
	near: string;
}

/** One set of discoveries: the artist drawn large, and the smaller cards beside it. */
export interface HomeDiscoveries {
	lead: SimilarArtist;
	songs: Track[];
	artists: SimilarArtist[];
}

/**
 * The top of Home, composed in main from several upstream pages and replaced twice a day. A
 * block that could not be filled is absent, and nothing else about the page depends on it.
 */
export interface HomeEdition {
	/** Tells one composition from another, since a slot can be given a second one. */
	id: number;
	/** When its slot of the day began, in epoch milliseconds. */
	startsAt: number;
	shortcuts: MusicEntity[];
	/** `covers` are of songs in the Supermix, drawn side by side behind its name. */
	mixes?: { supermixes: HomeSupermix[]; covers: string[]; others: Playlist[] };
	/** Pages of one block, the first of them on show. Empty when there is nothing to suggest. */
	discoveries: HomeDiscoveries[];
	releases: Album[];
}

export type RepeatMode = "off" | "all" | "one";
/** What the thumbs say about a track. "indifferent" is upstream's word for neither. */
export type TrackRating = "like" | "dislike" | "indifferent";
export type PlayerStatus = "idle" | "loading" | "playing" | "paused" | "error";
export type AudioQuality = "low" | "normal" | "high";
export type Theme = "dark" | "light" | "system";
export type NormalizationLevel = "off" | "quiet" | "normal" | "loud";
/** Who can reach a playlist. Upstream only lets a shareable one be collaborative. */
export type PlaylistPrivacy = "public" | "unlisted" | "private";

export interface QueueContext {
	type: "home" | "explore" | "album" | "playlist" | "search" | "library" | "radio";
	id?: RemoteId;
	title: string;
}

export interface PlaybackSnapshot {
	currentTrack?: Track;
	context?: QueueContext;
	queue: Track[];
	queueIndex: number;
	positionSeconds: number;
	volume: number;
	repeat: RepeatMode;
	shuffle: boolean;
	status: PlayerStatus;
	/** Why the last play attempt failed. Set only alongside `status: "error"`. */
	errorMessage?: string;
	/**
	 * When this device last played, or last refused another one's queue, in epoch milliseconds. What
	 * another device started before then is older news than this session, and is not offered.
	 */
	settledAt?: number;
}

/** What the account last played on another device, as YouTube Music holds it. A copy, not a live link. */
export interface DeviceQueue {
	/** Upstream's own line naming the device, localised: "From your iPhone". */
	label: string;
	queue: Track[];
	queueIndex: number;
	/** Where that device last said it was, which can be most of a minute behind. */
	positionSeconds: number;
	/** When its current track started there, in epoch milliseconds. */
	startedAt: number;
}

export interface AudioVariantFingerprint {
	itag: number;
	mimeType: string;
	codec: string;
	bitrate: number;
	durationMs: number;
}

export interface LyricsWord {
	text: string;
	startSeconds: number;
	endSeconds: number;
	/** Sung as a backing vocal: it was in parentheses, which is the one convention every source shares. */
	background?: boolean;
}

/**
 * A line with no `text` and no `background` is an instrumental break running to `endSeconds`, drawn
 * as dots. Every other empty line a source sends is dropped before it gets here.
 */
export interface LyricsLine {
	timeSeconds: number;
	/** The lead vocal, with any parenthesised backing vocal taken out into `background`. */
	text: string;
	background?: string;
	/** When singing stops. Only word-synced sources state it; a line-synced one ends at the next line. */
	endSeconds?: number;
	/** Present only from a word-synced source. `text` and `background` are these words joined. */
	words?: LyricsWord[];
}

/** Ordered best to worst: the tie-break when two providers answer at the same quality. */
export type LyricsSource = "LRCLIB" | "NetEase" | "YouTube Music";

export interface LyricsResult {
	source: LyricsSource;
	instrumental: boolean;
	lines: LyricsLine[];
	plainLyrics?: string;
	/** The provider's own credit line, when it states one. YouTube Music names who licensed the text. */
	attribution?: string;
}

export interface AuthState {
	/**
	 * `unentitled` is a session YouTube recognises but that holds no Music Premium subscription. It is
	 * its own status and not an error, since it is the account that is wrong for Nixie rather than
	 * the sign-in, and the only way out of it is another account or a subscription.
	 *
	 * `data-refused` is macOS refusing Nixie the linked browser's profiles, which a session read off disk
	 * needs every few minutes to stay playable. `browser` names it, and `allowBrowser` is the way out.
	 *
	 * `choose-account` is only ever an answer to a sign-in or to `switchAccount`: the session holds more
	 * than one Google account or channel, and the reader picks one of `accounts` before anything is linked.
	 */
	status: "signed-out" | "signing-in" | "authenticated" | "expired" | "unentitled" | "data-refused" | "choose-account";
	/**
	 * Names a sign-in's `choose-account`. A pushed `signed-out` that carries it closes that one: its browser
	 * signed out, or changed accounts, before anything was linked. It can arrive before the choice itself.
	 */
	offer?: string;
	/** Which account an `authenticated` session is, as a token that only ever compares equal to itself. */
	account?: string;
	accountName?: string;
	avatarUrl?: string;
	accounts?: GoogleAccount[];
	browser?: string;
}

/**
 * One identity the session can use YouTube Music as: a Google account's own channel, or a brand channel
 * it manages, each with a library of its own. `id` is a token main minted for this one offer. What it
 * stands for, the account's index and the channel's page id, stays in main.
 */
export interface GoogleAccount {
	id: string;
	name: string;
	handle?: string;
	/** The Google account behind the channel, stated only when the session holds more than one. */
	owner?: string;
	avatarUrl?: string;
}

/** A browser installed here whose data macOS keeps from Nixie until the reader allows it. */
export interface BlockedBrowser {
	browser: string;
	/** A data URL, like the one on `BrowserAccount`. */
	icon?: string;
}

export interface BrowserList {
	accounts: BrowserAccount[];
	/** Always empty off macOS, the one platform that guards a browser's folder. */
	blocked: BlockedBrowser[];
}

/** `refused` is a folder picked that left the browser as unreadable as it was. */
export type BrowserAccess = "allowed" | "cancelled" | "refused";

/** A browser profile on this computer that already holds a YouTube session. */
export interface BrowserAccount {
	browser: string;
	profile: string;
	/** Only set when the browser has more than its default profile, and only for display. */
	label?: string;
	/** The browser profile's own display name, when the browser states one. */
	accountName?: string;
	/**
	 * The Google account signed in to that browser profile. Usually, but not always, the account
	 * owning its YouTube cookies, so nothing may present it as the account Nixie will use.
	 */
	accountEmail?: string;
	/** Data URL of the profile's picture, read off disk. Never a path and never a Google URL. */
	avatar?: string;
	/** Data URL of the browser's own application icon. */
	icon?: string;
}

/**
 * A browser profile that has connected through the Nixie extension, as the sign-in screen shows it.
 * The disk-read path off macOS is dead for app-bound Chromium, so this is how a Windows Chrome reaches
 * the app: the extension reads its own cookies and the app pulls them through the native host.
 */
export interface ExtensionSource {
	/** Opaque, generated by the extension. The only thing that tells two profiles of one browser apart. */
	installId: string;
	/** For display only, the browser's own brand. */
	browser: string;
	/** Whether that profile holds a YouTube session at all. A signed-out row is shown and refused. */
	signedIn: boolean;
}

/**
 * Where the linked session came from, which decides how it is refreshed: a browser profile is re-read
 * off disk, an extension source is pulled through the native host. A legacy `linked-account.json` has
 * no `source` field and reads as a browser, the shape it always was. `authUser` is which of the
 * browser's Google accounts was chosen; a link without it uses the first, as every link once did.
 * `pageId` is the brand channel chosen on that account; a link without it uses the account's own channel.
 */
export type LinkedAccount = (
	| { source: "browser"; browser: string; profile: string }
	| { source: "extension"; installId: string; browser: string; pairingKey: string }
) & { authUser?: number; pageId?: string };

export interface Settings {
	theme: Theme;
	/**
	 * The app's language, and the language YouTube Music is asked to answer in, so shelf titles and
	 * genres read the same as the rest of the window. Undefined is `system`, which follows the device and
	 * is what a fresh install starts on, so a state file written before this existed needs no migration.
	 */
	language?: LanguageSetting;
	quality: AudioQuality;
	normalization: NormalizationLevel;
	volume: number;
	/**
	 * ISO 3166 alpha-2, deciding which charts, releases and recommendations YouTube Music answers
	 * with. Undefined leaves it to whatever youtube.com's own config infers, which is where it sat
	 * before this existed. Not a language: the app's own wording does not follow it.
	 */
	region?: string;
	/**
	 * Restricted Mode. Local rather than account-wide because upstream holds it that way too: it
	 * arrives in `account/get_setting` carrying no state and a `setClientSettingEndpoint` that names
	 * no api url, so it is a flag the client sets on its own session, not something the account keeps.
	 */
	restricted?: boolean;
	/**
	 * Whether a play is reported to YouTube Music's watch history, which is what personalises the
	 * home feed. Read as on unless it is exactly false, so a state file written before this field
	 * existed needs no migration.
	 */
	reportHistory?: boolean;
	/**
	 * Whether the system notification naming the next track is shown when the queue advances on its
	 * own. Read as on unless it is exactly false, for the same reason `reportHistory` is.
	 */
	notifyTrackChange?: boolean;
	/**
	 * Whether a queue that has run out is extended with a radio seeded off its last track, so the
	 * music keeps going. Read as on unless it is exactly false, for the same reason `reportHistory` is.
	 */
	autoplay?: boolean;
	/**
	 * Experimental word-synced lyrics: NetEase is asked for word timing, and a line-synced LRCLIB
	 * answer no longer ends the lookup. Read as off unless it is exactly true, so a state file written
	 * before this existed stays on the line-synced ranking.
	 */
	flowingLyrics?: boolean;
}

export interface WindowBounds {
	x?: number;
	y?: number;
	width: number;
	height: number;
}

export interface PersistedState {
	version: 1;
	playback: PlaybackSnapshot;
	settings: Settings;
	windowBounds?: WindowBounds;
	recentSearches: string[];
}

export type MusicQuery =
	/** Both are tokens minted in main, opaque here: a chip's browse parameters, or the next page. */
	| { type: "home"; filter?: string; continuation?: string }
	| { type: "explore"; browseId?: RemoteId; params?: string }
	| { type: "suggestions"; query: string }
	| { type: "search"; query: string; filter?: "songs" | "albums" | "artists" | "playlists"; continuation?: string }
	| { type: "library"; filter?: "songs" | "albums" | "artists" | "playlists"; continuation?: string }
	/**
	 * The endless queue upstream builds around one song. Its first page only, see `extractQueueTracks`.
	 * A `WatchTarget` names the queue itself instead, and `id` is then the song it opens on.
	 */
	| { type: "radio"; id: RemoteId; playlistId?: RemoteId; params?: string }
	| { type: "album" | "artist" | "playlist"; id: RemoteId; continuation?: string };

export type MusicCommand =
	| { type: "rate"; trackId: RemoteId; rating: TrackRating }
	| { type: "subscribe"; artistId: RemoteId; subscribed: boolean }
	/** Holds a release in the library. `id` is an album's browse id or a playlist's, not a track's. */
	| { type: "library-save"; id: RemoteId; saved: boolean }
	| { type: "history"; trackId: RemoteId; positionSeconds: number }
	| { type: "playlist-create"; title: string; description?: string; privacy: PlaylistPrivacy; collaborate?: boolean }
	| { type: "playlist-update"; playlistId: RemoteId; title?: string; description?: string; privacy?: PlaylistPrivacy }
	| { type: "playlist-add"; playlistId: RemoteId; trackIds: RemoteId[] }
	| { type: "playlist-remove"; playlistId: RemoteId; itemIds: RemoteId[] }
	/**
	 * A move names the row it lands before, or, when it lands last, the row it lands after: upstream
	 * addresses the two with different actions, and the last row has no successor to name.
	 */
	| {
			type: "playlist-reorder";
			playlistId: RemoteId;
			itemId: RemoteId;
			beforeItemId?: RemoteId;
			afterItemId?: RemoteId;
	  }
	| { type: "playlist-delete"; playlistId: RemoteId }
	/** Gives a playlist a cover of its own, a square JPEG, or without one takes that cover off again. */
	| { type: "playlist-cover"; playlistId: RemoteId; image?: Uint8Array }
	/** Writes one YouTube Music account setting, which applies to every device signed in. */
	| { type: "account-setting"; key: AccountSettingKey; enabled: boolean };

export type MusicEntity = Track | Album | Artist | Playlist | PlaylistItem;

/**
 * How long main serves a resolved `nixie://app/media/…` id before refusing it. The renderer reads the
 * same number to stop reusing a deck whose id has run out, which a paused or restored deck otherwise
 * does after hours without playback.
 */
export const MEDIA_ID_LIFETIME_MS = 4 * 60 * 60 * 1000;

export interface ResolvedMedia {
	url: string;
	fingerprint: AudioVariantFingerprint;
	/** Integrated loudness YouTube reports for this exact variant, in LUFS. */
	integratedLufs?: number;
}

/** Upstream refused the track for this account. The reason is upstream's own wording, localised. */
export interface UnavailableMedia {
	unavailable: string;
}

/** What the About tab states about the build it is running in. */
export interface AppInfo {
	version: string;
	electron: string;
	chrome: string;
	/** Already formatted for display, e.g. "macOS 25.6.0", "Windows 10.0.26100", "Linux 6.8.0". */
	os: string;
	arch: string;
}

/**
 * What the About tab's update row is showing. Main owns it and pushes every change, since the
 * startup check runs long before that page is opened and a renderer would otherwise have missed
 * the events that led here. "unsupported" is a development build, which has no feed to ask.
 */
export interface UpdateState {
	status: "unsupported" | "checking" | "current" | "available" | "downloading" | "ready" | "error";
	/** The version being offered, once one is. */
	version?: string;
	/** Whole percent of the download, while it runs. */
	percent?: number;
}

/** The documents shipped inside the app bundle, named rather than pathed. */
export type BundledDocument =
	| "LICENSE"
	| "PRIVACY.md"
	| "SECURITY.md"
	| "THIRD_PARTY_LICENSES.txt"
	| "THIRD_PARTY_NOTICES.md";

export interface MediaCommand {
	type: "play" | "pause" | "toggle" | "next" | "previous" | "seek";
	positionSeconds?: number;
}

export interface NixieBridge {
	auth: {
		state(): Promise<AuthState>;
		browsers(): Promise<BrowserList>;
		/** Opens the system panel on that browser's folder, which is how macOS lets the reader allow it. */
		allowBrowser(browser: string): Promise<BrowserAccess>;
		importFromBrowser(account: BrowserAccount): Promise<AuthState>;
		/** Answers a `choose-account` state with the `id` of one of the accounts it offered. */
		chooseAccount(id: string): Promise<AuthState>;
		/** Offers the linked session's accounts again. The link stands until another one is chosen. */
		switchAccount(): Promise<AuthState>;
		signOut(): Promise<AuthState>;
		/** Browser profiles connected through the extension, as main holds them now. */
		extensionSources(): Promise<ExtensionSource[]>;
		/** Adopt the session an extension source holds after authenticating it with its pairing code. */
		linkExtension(installId: string, pairingSecret: string): Promise<AuthState>;
		/**
		 * The sign-in view is open while the user goes off to install the extension, so a row that only
		 * appeared on a poll would be a spinner nobody trusts. Pushed the way `update.onState` is.
		 */
		onExtensionSources(listener: (sources: ExtensionSource[]) => void): () => void;
		/**
		 * The session an extension holds is re-read when that browser reconnects, which at a cold start
		 * is a minute after `state()` answered. Main pushes what the re-read made of it, the same way.
		 */
		onAuthState(listener: (state: AuthState) => void): () => void;
	};
	music: {
		query(request: MusicQuery): Promise<Page<MusicEntity>>;
		command(request: MusicCommand): Promise<{ ok: true; id?: string }>;
		/** Undefined when upstream states no rating for the track, which reads as neither thumb. */
		rating(trackId: RemoteId): Promise<TrackRating | undefined>;
		/** Empty when YouTube Music will not state them, which the page shows as a link out. */
		accountSettings(): Promise<AccountSetting[]>;
		/** Undefined when nothing was left on another device, or YouTube Music would not say. */
		deviceQueue(): Promise<DeviceQueue | undefined>;
	};
	home: {
		/** Undefined when there was nothing to compose one from, which leaves Home upstream's own feed. */
		edition(): Promise<HomeEdition | undefined>;
		/** Tells main a page of discoveries was looked at, so that nobody on it is suggested again this week. */
		discoveriesSeen(page: number): Promise<void>;
	};
	player: {
		resolve(trackId: string, quality: AudioQuality): Promise<ResolvedMedia | UnavailableMedia>;
		onMediaCommand(listener: (command: MediaCommand) => void): () => void;
		position(positionSeconds: number): void;
		/** Announces a track the queue moved to on its own. Main decides whether anything is shown. */
		notify(track: Track): Promise<void>;
		/**
		 * Whether the platform refused the last banner it was asked to draw. False until one is, since
		 * nothing can ask whether the app is allowed to post one before trying.
		 */
		notifyRefused(): Promise<boolean>;
	};
	local: {
		load(): Promise<PersistedState>;
		save(state: PersistedState): Promise<void>;
		clear(selection: "session" | "all"): Promise<void>;
		exportDiagnostics(): Promise<void>;
		diagnostics(): Promise<string>;
		reportIssue(): Promise<void>;
		rendererError(
			kind: "error" | "unhandledrejection" | "react" | "playback",
			error: { name: string; code?: string; status?: number }
		): Promise<void>;
		/** One of the documents shipped in the bundle, read by name from a fixed set. */
		document(name: BundledDocument): Promise<string>;
	};
	app: {
		info(): Promise<AppInfo>;
		/** A value, not a call: the shell paints its window-control padding before an await could answer. */
		platform: NixiePlatform;
		/** Opens the macOS Files & Folders pane. Does nothing on any other platform. */
		openPrivacySettings(): Promise<void>;
		/** Restarts the app, which is when macOS applies a permission granted while it ran. */
		relaunch(): Promise<void>;
		/** Native trackpad contact boundaries, which DOM wheel events do not expose. */
		onScrollGesture(listener: (gesture: ScrollGesture) => void): () => void;
	};
	update: {
		/** The state as main holds it now, for a page that mounted after the events. */
		state(): Promise<UpdateState>;
		/** Both report through `onState` rather than resolving with anything. */
		check(): Promise<void>;
		install(): Promise<void>;
		onState(listener: (state: UpdateState) => void): () => void;
	};
}

declare global {
	interface Window {
		nixie?: NixieBridge;
	}
}
