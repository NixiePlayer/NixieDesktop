import { toast } from "#/components/ui/toast";
import { messages } from "#/lib/i18n";
import { updateStoredState } from "#/lib/stored-state";
import { isUnavailable, markUnavailable } from "#/lib/unavailable";
import {
	MEDIA_ID_LIFETIME_MS,
	type DeviceQueue,
	type NixieBridge,
	type PlaybackSnapshot,
	type QueueContext,
	type Settings,
	type Track,
} from "#/shared/contracts";
import { defaultState } from "#/shared/defaults";
import { diagnosticError } from "#/shared/diagnostics";
import { isTrack } from "#/shared/entities";
import { dbToLinear, normalizationGainDb, normalizationTargets, volumeGain } from "#/shared/normalization";
import { nextPlayableIndex } from "#/shared/queue";

/** Upstream refused the track for this account, `message` being its reason. An answer, not a failure. */
class Unavailable extends Error {}

const playable = (track: Track) => !isUnavailable(track);

export interface EngineState {
	playback: PlaybackSnapshot;
	gainDb: number;
	/** Names the other device while its queue stands in the player, not yet taken over. */
	offer?: string;
}

/** Injection points exist so the engine can be exercised in vitest's node environment. */
export interface AudioEngineDeps {
	bridge?: NixieBridge;
	createAudio?: () => HTMLAudioElement;
	createAudioContext?: () => AudioContext;
	random?: () => number;
}

export interface AudioEngine {
	subscribe(listener: () => void): () => void;
	getSnapshot(): EngineState;
	subscribePosition(listener: () => void): () => void;
	getPosition(): number;
	/**
	 * The playhead read off the playing deck at call time, for the word highlight, which is drawn every
	 * frame and cannot wait on `timeupdate`. Anything but playing answers the last reported position,
	 * since a deck being switched still holds the old track's time.
	 */
	getLivePosition(): number;
	start(): Promise<void>;
	dispose(): void;
	play(track?: Track, queue?: Track[], context?: QueueContext): Promise<void>;
	enqueue(tracks: Track[], at: "next" | "end"): void;
	setQueue(queue: Track[], context?: QueueContext): void;
	dequeue(index: number): void;
	/**
	 * Puts another device's queue in the player, paused, until it is played or edited here, which makes it
	 * this device's own, or dismissed. Refused while something plays and when this device played later.
	 */
	offer(queue: DeviceQueue): void;
	/** Puts back what the offered queue stands in for. */
	dismissOffer(): void;
	pause(): void;
	toggle(): void;
	/**
	 * The settings page saved. The track already prepared takes the new level on its own deck, and is
	 * resolved again only for a new quality. The one playing keeps its gain: it is fixed for a whole play.
	 */
	settingsChanged(settings: Settings): void;
	/** `unwatched` marks a move nobody in the app saw asked for, which is a hardware media key. */
	next(unwatched?: boolean): void;
	previous(unwatched?: boolean): void;
	seek(seconds: number): void;
	setVolume(volume: number): void;
	toggleShuffle(): void;
	cycleRepeat(): void;
}

/** There are two decks and only ever two, which is what lets either be indexed without a guard. */
type Deck = 0 | 1;

interface Preloaded {
	track: Track;
	index: number;
	deck: Deck;
	quality: Settings["quality"];
	restored?: boolean;
}

/** A preload still resolving. One of an older generation, or that another took the place of, never lands. */
interface Preloading {
	track: Track;
	index: number;
	token: number;
	done: Promise<void>;
}

const gainFor = (lufs: number | undefined, { normalization }: Settings) =>
	normalization === "off" ? 0 : normalizationGainDb(lufs, normalizationTargets[normalization]);

const PERSIST_INTERVAL_MS = 5000;
const PREVIOUS_RESTART_SECONDS = 2;
const PLAY_START_TIMEOUT_MS = 15_000;
/**
 * How long a playing deck may wait for data before the wait is logged. A seek or a slow first range
 * waits for a moment and recovers on its own; one still waiting after this is a stream that stopped.
 */
const MEDIA_WAIT_REPORT_MS = 5000;
/**
 * How long after a preload failed it is tried again, while the track before it still plays, doubled for
 * every further failure: soon enough for a track near its end, and only a few requests over a whole one.
 */
const PRELOAD_RETRY_MS = 1000;
const PRELOAD_RETRY_MAX_MS = 60_000;
/**
 * This close to the end, a prepared track that is still a right one stays as it is. Replacing it for a new
 * quality or a new roll of the die takes a resolve and a load, and the boundary would not wait for them.
 */
const PRELOAD_KEEP_SECONDS = 10;
/** How often, and how many times, a context that lost its output is asked to start again. */
const CONTEXT_RETRY_MS = 1000;
const CONTEXT_RETRIES = 5;

/**
 * `ended` only fires once the current deck has already drained, and starting a media element takes
 * Chromium a few frames even when it is preloaded and fully buffered, so a switch driven off `ended`
 * always leaves a hole between the two tracks. The handoff is armed ahead of the boundary instead:
 * the preloaded deck is started this far early and the outgoing deck is left to play its own tail
 * out underneath it, so the join is an overlap of at most this long rather than a gap.
 *
 * Measured on the audio thread (an AudioWorklet tapping each deck), the preloaded deck's first
 * samples land in the render quantum `play()` is called in, and the outgoing deck falls silent about
 * 18ms before its `currentTime` says it ends. So this lead is an overlap of about 30ms, and what it
 * guards against is only the timer firing late on a busy renderer. That holds because `play` starts
 * the preloaded deck before it awaits anything: behind the settings round trip the same lead was
 * used up by main and by React, and a busy main process turned it into a gap.
 *
 * ponytail: one fixed lead, not a measured start latency. Overshoot costs a sliver of overlap,
 * undershoot brings back a sliver of gap; tap the decks again if a transition ever sounds doubled.
 */
const SWITCH_LEAD_MS = 50;
/** Far enough out that a `timeupdate` (roughly every 250ms) always lands inside it. */
const HANDOFF_ARM_SECONDS = 2;
/** How far ahead of its planned moment the armed switch may still find the deck and switch anyway. */
const HANDOFF_SLACK_MS = 20;
/**
 * A deck is reused only while its media id has this long left to live, so the track resumed on it can
 * play out before main starts refusing the ranges it still has to fetch. Chromium drops a paused
 * element's buffer within a minute, so a resume always fetches again and an expired id is silence.
 * ponytail: one fixed margin rather than the track's remaining length; the error recovery below
 * catches the rare track that outlives it.
 */
const SOURCE_REUSE_MS = MEDIA_ID_LIFETIME_MS - 60 * 60 * 1000;

export function createAudioEngine(deps: AudioEngineDeps = {}): AudioEngine {
	const random = deps.random ?? Math.random;
	const createAudio = deps.createAudio ?? (() => new Audio());
	const createAudioContext = deps.createAudioContext ?? (() => new AudioContext());
	const getBridge = () => deps.bridge ?? (typeof window === "undefined" ? undefined : window.nixie);

	let state: EngineState = { playback: defaultState().playback, gainDb: 0 };
	let position = 0;
	let active: Deck = 0;
	let preloaded: Preloaded | undefined;
	/** The preload still resolving, which a track that runs out before it lands waits for. */
	let preloading: Preloading | undefined;
	/** When a preload that failed may be tried again. Nothing else would before the track runs out. */
	let preloadRetryAt: number | undefined;
	let preloadFailures = 0;
	/** As the store last had them: read on every play, and told by the settings page in between. */
	let settings = defaultState().settings;
	let generation = 0;
	let ready = false;
	let startPromise: Promise<void> | undefined;
	let audioContext: AudioContext | undefined;
	let master: GainNode | undefined;
	let gains: GainNode[] = [];
	let persistTimer: ReturnType<typeof setInterval> | undefined;
	let handoffTimer: ReturnType<typeof setTimeout> | undefined;
	let loadingTimer: ReturnType<typeof setTimeout> | undefined;
	let contextTimer: ReturnType<typeof setTimeout> | undefined;
	let handoff = false;
	/** The one extension in flight for its seed, shared so the boundary never asks for a second radio. */
	let extending: { seed: string; done: Promise<boolean> } | undefined;
	/** The active deck played to its end and nothing follows it yet. */
	let drained = false;
	/** Set by the callers of `move` nobody watched happen, and read by `play` on the same tick. */
	let unwatchedMove = false;
	let restoreTo = 0;
	/** The last track that started playing, and so the last one YouTube Music was told about. */
	let heard: string | undefined;
	/** This device's own session, kept aside while another device's queue is offered in its place. */
	let held:
		| { playback: PlaybackSnapshot; position: number; heard?: string; startedAt: number; offeredAt: number }
		| undefined;
	/** See `PlaybackSnapshot.settledAt`. */
	let settledAt = 0;
	/** The track on the active deck was asked for, and has not been reported as started. */
	let unreported = false;
	/** When each deck's media was asked for, which is never later than when main minted its id. */
	const preparedAt: [number, number] = [0, 0];
	/** The loudness of what each deck was loaded with, absent for an unmeasured stream, and the gain it has. */
	const loudness: [number | undefined, number | undefined] = [undefined, undefined];
	const gainsDb: [number, number] = [0, 0];
	const reusable = (deck: Deck) => Date.now() - preparedAt[deck] < SOURCE_REUSE_MS;
	/** The generation the one automatic retry after a failed deck runs under. */
	let recovery = -1;
	/**
	 * The step a playback start is waiting on, named in the report when its timeout fires. The one line
	 * a user sends back cannot otherwise tell a slow resolve from a stalled stream or a dead audio device.
	 */
	let startStage: "SETTINGS" | "RESOLVE" | "AUDIO_CONTEXT" | "MEDIA" = "SETTINGS";

	const listeners = new Set<() => void>();
	const positionListeners = new Set<() => void>();

	const emit = () => listeners.forEach((listener) => listener());
	const emitPosition = () => positionListeners.forEach((listener) => listener());

	function set(patch: Partial<PlaybackSnapshot>, gainDb = state.gainDb) {
		state = { ...state, playback: { ...state.playback, ...patch }, gainDb };
		emit();
	}

	function reportFailure(error: unknown) {
		void getBridge()
			?.local?.rendererError?.("playback", diagnosticError(error))
			.catch(() => undefined);
	}

	function setPosition(value: number) {
		position = value;
		// Main writes it beside the stored track, which an offered queue is not.
		if (!held) getBridge()?.player.position?.(value);
		emitPosition();
	}

	/**
	 * Tells YouTube Music what was played, which is what personalises the home feed: without it the
	 * recommendations are built from listening that happened somewhere else. Optional the whole way
	 * down and never awaited, because a report is worth strictly less than the playback it reports,
	 * and the engine's own tests run against a bridge with no music surface at all.
	 * ponytail: nothing is reported for a track quit mid-play or paused and never resumed. Reporting
	 * from `pause` would count every pause as the end of a play.
	 */
	function report(trackId: string, positionSeconds: number) {
		void getBridge()
			?.music?.command?.({ type: "history", trackId, positionSeconds })
			?.catch(() => undefined);
	}

	/**
	 * Names the track the queue moved to on its own, which is the one move nobody watched happen.
	 * Optional and never awaited for the same reasons `report` is, and sent only once the deck is
	 * actually playing, so a track that fails to resolve never announces itself. Whether anything is
	 * drawn is main's to decide: the setting lives in the store main already holds.
	 */
	function announce(track: Track) {
		void getBridge()
			?.player?.notify?.(track)
			?.catch(() => undefined);
	}

	const elements: [HTMLAudioElement, HTMLAudioElement] = [createAudio(), createAudio()];
	const waitTimers: [ReturnType<typeof setTimeout> | undefined, ReturnType<typeof setTimeout> | undefined] = [
		undefined,
		undefined,
	];
	elements.forEach((element, deck) => {
		element.preload = "auto";
		// `createMediaElementSource` is spec-required to output silence for a tainted element, and in
		// development the page is served from the Vite origin while the stream comes from
		// nixie://app, so without a CORS fetch the graph plays nothing. Packaged builds are
		// same-origin and unaffected either way.
		element.crossOrigin = "anonymous";
		// Pausing queues a final `timeupdate`, and switching tracks reuses the deck it just paused,
		// so without the `paused` guard the old track's position lands back on the clock after
		// `play` reset it, and stays there until the new source loads. The lyrics panel read that
		// as the new song already being minutes in and opened halfway down.
		element.addEventListener("timeupdate", () => {
			if (deck !== active || element.paused) return;
			setPosition(element.currentTime);
			if (preloadRetryAt !== undefined && Date.now() >= preloadRetryAt) refreshPreload();
			armHandoff(element);
		});
		// A stream that stops arriving mid-track fires `waiting` and then nothing at all: no `error`, since
		// Chromium keeps retrying, and no `timeupdate`, since the clock has stopped. Only logged, once per
		// wait, so a report says the track went silent and when, not just that the next start failed.
		element.addEventListener("waiting", () => {
			clearTimeout(waitTimers[deck]);
			waitTimers[deck] = setTimeout(() => {
				if (deck === active && !element.paused && state.playback.status === "playing") {
					reportFailure({ name: "Error", code: "MEDIA_WAITING" });
				}
			}, MEDIA_WAIT_REPORT_MS);
		});
		element.addEventListener("playing", () => clearTimeout(waitTimers[deck]));
		element.addEventListener("ended", () => {
			if (deck !== active) return;
			drained = true;
			advance();
		});
		element.addEventListener("error", () => {
			// The source is what failed, usually an id or a signed URL that expired while nothing played, so
			// the deck is never reused again, whatever happens next: a pause landing mid-recovery cancels
			// the fresh resolve, and the next press has to resolve rather than resume this element.
			preparedAt[deck] = 0;
			if (preloaded?.deck === deck) preloaded = undefined;
			if (deck !== active) {
				// Emptying a deck fires nothing, so this is the prepared track, which has to be ready again.
				retryPreload();
				return;
			}
			const { status } = state.playback;
			// Paused, nothing more: the playhead is kept and the next press resolves a fresh source.
			if (status === "paused") return;
			// Playing, the same fresh resolve happens at once from where the listener was, one time only:
			// a stream that fails again straight away is a real failure and is reported as one.
			if ((status === "playing" || status === "loading") && recovery !== generation) {
				preloaded = undefined;
				recovery = generation + 1;
				void play();
				return;
			}
			// MediaError codes are the only detail the element gives up, and 4 (SRC_NOT_SUPPORTED)
			// is what an upstream rejection looks like from here.
			reportFailure({
				name: "MediaError",
				code: ["", "MEDIA_ERR_ABORTED", "MEDIA_ERR_NETWORK", "MEDIA_ERR_DECODE", "MEDIA_ERR_SRC_NOT_SUPPORTED"][
					element.error?.code ?? 0
				],
			});
			set({ status: "error", errorMessage: messages().shell.mediaError(element.error?.code ?? 0) });
		});
		element.addEventListener("durationchange", () => {
			if (deck === active) syncDuration(element);
		});
		element.addEventListener("loadedmetadata", () => {
			if (deck !== active || restoreTo <= 0) return;
			element.currentTime = restoreTo;
			setPosition(restoreTo);
			restoreTo = 0;
		});
	});

	/**
	 * Upstream states no length for most shelf, radio and search rows, and a track that says 0 leaves
	 * the seek bar pinned at zero with every click landing back at the start. The loaded media is the
	 * only place the real length exists, so it is written back onto the track, and onto its queue row
	 * as the same object: `play` resolves a click to a row by identity first.
	 */
	function syncDuration(element: HTMLAudioElement) {
		const seconds = Math.round(element.duration);
		const current = state.playback.currentTrack;
		if (!current || !Number.isFinite(seconds) || seconds <= 0 || current.durationSeconds === seconds) return;
		const patched = { ...current, durationSeconds: seconds };
		set({
			currentTrack: patched,
			queue: state.playback.queue.map((item) => (item === current ? patched : item)),
		});
	}

	// Created lazily under a user gesture. Building it earlier leaves it suspended by
	// Chromium's autoplay policy, which means silence.
	function ensureGraph() {
		if (audioContext) return;
		const context = createAudioContext();
		// Chromium stops a context whose output device fails (on Windows: a Bluetooth drop, a default-device
		// switch, sleep) and says so only through these two events, while every deck on it freezes without
		// an event of its own. Nothing here ever suspends the context, so any state but running is news.
		context.addEventListener("error", () => reportFailure({ name: "Error", code: "AUDIO_CONTEXT_ERROR" }));
		context.addEventListener("statechange", () => {
			// A string, since the DOM types do not list "interrupted" yet.
			const contextState: string = context.state;
			if (contextState === "suspended" || contextState === "interrupted") {
				reportFailure({ name: "Error", code: `AUDIO_CONTEXT_${contextState.toUpperCase()}` });
				// A try under way looks at the state again by itself: an output that stops as soon as it starts
				// would otherwise be asked again without a pause.
				if (contextTimer === undefined) restartContext(CONTEXT_RETRIES);
			}
		});
		const bus = context.createGain();
		bus.gain.value = volumeGain(state.playback.volume);
		bus.connect(context.destination);
		gains = elements.map((element) => {
			const gain = context.createGain();
			context.createMediaElementSource(element).connect(gain).connect(bus);
			return gain;
		});
		audioContext = context;
		master = bus;
	}

	/**
	 * A context that lost its output stays stopped until it is asked to start, with the deck frozen and the
	 * app still saying it plays. The output that takes over can need a moment to appear, hence the tries.
	 * With none it pauses, which is what the listener hears, and the next press starts the context again.
	 */
	function restartContext(tries: number) {
		contextTimer = undefined;
		if (!audioContext || audioContext.state === "running" || state.playback.status !== "playing") return;
		if (!tries) return pause();
		// Armed first, since it is what says a try is under way to whatever the next line sets off.
		contextTimer = setTimeout(() => restartContext(tries - 1), CONTEXT_RETRY_MS);
		audioContext.resume().catch(() => undefined);
	}

	async function persist() {
		const bridge = getBridge();
		if (!bridge || !ready) return;
		if (state.playback.status === "playing") settledAt = Date.now();
		await updateStoredState(bridge, (stored) => ({
			...stored,
			playback: {
				...(held ? ownPlayback(held.playback) : state.playback),
				positionSeconds: held?.position ?? position,
				settledAt,
			},
		}));
	}

	/** The session kept aside, with what the listener set on the player in the meantime. */
	function ownPlayback(playback: PlaybackSnapshot): PlaybackSnapshot {
		const { volume, repeat, shuffle } = state.playback;
		return { ...playback, volume, repeat, shuffle };
	}

	/**
	 * Resolves media and writes the source and the fixed gain. Answers the quality it asked for, or nothing
	 * when it came too late.
	 * The `live` check is what stops a late preload from clobbering a deck that has since become the
	 * active, playing one, or that was given to another track.
	 */
	async function prepare(track: Track, deck: Deck, live: () => boolean): Promise<Settings["quality"] | undefined> {
		const bridge = getBridge();
		if (!bridge) return undefined;
		const requestedAt = Date.now();
		const { quality } = settings;
		const media = await bridge.player.resolve(track.id, quality);
		if (!live()) return undefined;
		if ("unavailable" in media) {
			markUnavailable(track.id);
			throw new Unavailable(media.unavailable);
		}
		preparedAt[deck] = requestedAt;
		const element = elements[deck];
		element.src = media.url;
		element.load();
		loudness[deck] = media.integratedLufs;
		setGain(deck);
		return quality;
	}

	function setGain(deck: Deck) {
		const gainDb = gainFor(loudness[deck], settings);
		gainsDb[deck] = gainDb;
		gains[deck]?.gain.setValueAtTime(dbToLinear(gainDb), audioContext?.currentTime ?? 0);
	}

	/**
	 * Autoplay: a queue that has run out is grown with the radio YouTube Music builds around its own
	 * last row, so listening does not end at the bottom of an album. The seed is the queue's last
	 * track and not the one playing, because those differ exactly when it matters: the queue is
	 * extended while the last track is still playing, and seeding off the current one would answer
	 * for a song several rows back and repeat what has just been heard.
	 *
	 * The whole page goes in rather than a slice. That is what upstream's own queue does, and
	 * `extractQueueTracks` already caps it, so trimming here would only mean asking again sooner.
	 * Rows already in the queue are dropped: a radio seeded off the last track tends to open on it.
	 *
	 * One in-flight promise is shared, since both the preload and the boundary can reach the end of
	 * the queue, and two radios for one seed are two different hundred-song orders. A failure is
	 * false, never a throw: a radio that will not load costs the extension and nothing else.
	 */
	function extendQueue(): Promise<boolean> {
		const last = state.playback.queue.at(-1);
		if (!last) return Promise.resolve(false);
		if (extending?.seed === last.id) return extending.done;
		// The queue it was asked for is the one that still ends on its seed, whatever was paused, resumed or
		// played in the meantime.
		const wanted = () => state.playback.queue.at(-1)?.id === last.id;
		const run = { seed: last.id, done: Promise.resolve(false) };
		extending = run;
		run.done = (async () => {
			try {
				// Settings are read fresh here for the same reason `play` reads them: the settings page
				// writes straight to the store and has no way back into the engine.
				const stored = await getBridge()?.local.load();
				if (!stored || stored.settings.autoplay === false || !wanted()) return false;
				// Optional the whole way down like `report`: the engine's own tests run against a bridge
				// with no music surface at all, and playback has to survive one.
				const page = await getBridge()?.music?.query?.({ type: "radio", id: last.id });
				if (!page || !wanted()) return false;
				const held = new Set(state.playback.queue.map((item) => item.id));
				// An episode's radio is other episodes and a song's is songs, and each keeps to its own: a
				// podcast queue that ran into music (or the other way round) is the wrong thing to keep going.
				// A greyed-out row extends nothing, and a radio of only those would ask for the next at once.
				const rows = page.items
					.filter(isTrack)
					.filter((item) => !held.has(item.id) && playable(item) && Boolean(item.episode) === Boolean(last.episode));
				if (!rows.length) return false;
				update({ queue: [...state.playback.queue, ...rows] });
				return true;
			} catch {
				return false;
			}
		})().finally(() => {
			if (extending === run) extending = undefined;
		});
		return run.done;
	}

	/**
	 * Prepares whatever `move("next")` will actually play, which is not the row after this one:
	 * repeat "one" replays this track, repeat "all" wraps off the end, and shuffle jumps. Preparing
	 * `queueIndex + 1` regardless meant those three all missed the fast path and resolved a stream
	 * from scratch at the boundary, which is seconds of silence rather than a gap.
	 */
	function preloadNext() {
		const { queueIndex, queue, repeat, shuffle } = state.playback;
		const result = nextPlayableIndex(queue, queueIndex, repeat, "next", random, shuffle, playable);
		if (result.shouldStop) {
			preloadRetryAt = undefined;
			// The extension happens here, a whole track before the queue actually runs out, rather than
			// at the boundary: a radio fetched once the deck has drained is silence for as long as the
			// round trip takes, while one fetched now leaves time to preload its first row and hand off
			// to it gaplessly. Re-entering cannot loop, since appended rows are exactly what stops
			// `nextQueueIndex` reporting `shouldStop` again.
			void extendQueue().then((grew) => {
				if (grew) refreshPreload();
			});
			return;
		}
		preloadRow(result.index);
	}

	function preloadRow(index: number) {
		const track = state.playback.queue[index];
		if (!track) return;
		const deck = active === 0 ? 1 : 0;
		preloadRetryAt = undefined;
		const run: Preloading = { track, index, token: generation, done: Promise.resolve() };
		preloading = run;
		const live = () => preloading === run && run.token === generation;
		run.done = prepare(track, deck, live)
			.then((quality) => {
				// The row is read off the run, since a queue edit meanwhile can have moved it.
				if (quality && live()) preloaded = { track, index: run.index, deck, quality };
			})
			.catch((error: unknown) => {
				if (!live()) return;
				if (!(error instanceof Unavailable)) {
					retryPreload();
					return;
				}
				// The refused row is marked now, so asking again prepares the one after it. Each pass marks
				// one more row, which is what keeps this from repeating.
				preloaded = undefined;
				preloadNext();
			})
			.finally(() => {
				if (preloading === run) preloading = undefined;
			});
	}

	function retryPreload() {
		preloadRetryAt = Date.now() + Math.min(PRELOAD_RETRY_MS * 2 ** preloadFailures++, PRELOAD_RETRY_MAX_MS);
	}

	/** The row that follows now, `held` being the track prepared when that was last decided. */
	function followingIndex(held: Track): number | undefined {
		const { queueIndex, queue, repeat, shuffle } = state.playback;
		if (shuffle && repeat !== "one" && queue.length > 1) {
			const index = queue.indexOf(held);
			return index === queueIndex || !playable(held) ? undefined : index;
		}
		const result = nextPlayableIndex(queue, queueIndex, repeat, "next", random, shuffle, playable);
		return result.shouldStop ? undefined : result.index;
	}

	/**
	 * Makes the prepared track the one that follows now, after anything that can change which that is: an
	 * edit of the queue, repeat, shuffle. Left alone, the boundary plays the wrong track, or finds the
	 * right one not loaded and is silent for as long as a resolve takes. A row that still follows is only
	 * pointed at again. Under shuffle any row does, so the roll already made stands, unless it was made
	 * before shuffle was on.
	 */
	function refreshPreload(reroll = false) {
		preloadRetryAt = undefined;
		// A restored session, or a queue edited while paused on an empty deck: `play` prepares what follows.
		if (!audioContext || preloaded?.restored) return;
		if (state.playback.status !== "loading" && !elements[active].src) return;
		// Both at once is a track being prepared again for a new quality: one row, held twice.
		const resolving = preloading?.token === generation ? preloading : undefined;
		const held = preloaded ?? resolving;
		const { duration, currentTime } = elements[active];
		const ending = duration - currentTime < PRELOAD_KEEP_SECONDS;
		if (held && (!reroll || ending)) {
			const index = followingIndex(held.track);
			if (index !== undefined && state.playback.queue[index]?.id === held.track.id) {
				if (preloaded) preloaded.index = index;
				if (resolving) resolving.index = index;
				// Good to play until the new stream replaces it, so it stays held meanwhile.
				if (preloaded && !resolving && preloaded.quality !== settings.quality && !ending) preloadRow(index);
				return;
			}
		}
		preloaded = undefined;
		preloading = undefined;
		clearHandoff();
		preloadNext();
	}

	/**
	 * The active deck ran out. A track sought to its end straight after it started does so while its
	 * successor is still resolving: waiting for that preload is the rest of one resolve, while moving now
	 * resolves the same track a second time from scratch on this deck. A pause meanwhile keeps it paused.
	 */
	function advance() {
		const token = generation;
		if (preloaded || preloading?.token !== token) return move("next", true);
		void preloading.done.then(() => {
			// A seek back meanwhile took the track off its end.
			if (drained && token === generation && state.playback.status === "playing") advance();
		});
	}

	/** Cancels the start under way, and not the preload: the track it follows is still the current one. */
	function renewGeneration() {
		const kept = preloading?.token === generation ? preloading : undefined;
		generation += 1;
		if (kept) kept.token = generation;
		return generation;
	}

	/** The current track is heard from here on, whichever way its start went. */
	function begin(current: Track) {
		set({ status: "playing" }, gainsDb[active]);
		// An output lost while the deck was starting said so before there was anything to start again.
		if (contextTimer === undefined) restartContext(CONTEXT_RETRIES);
		if (!unreported) return;
		unreported = false;
		heard = current.id;
		report(current.id, 0);
	}

	function clearHandoff() {
		clearTimeout(handoffTimer);
		handoffTimer = undefined;
	}

	function clearLoadingTimeout() {
		clearTimeout(loadingTimer);
		loadingTimer = undefined;
	}

	function armLoadingTimeout(token: number) {
		clearLoadingTimeout();
		loadingTimer = setTimeout(() => {
			loadingTimer = undefined;
			if (token !== generation) return;
			generation += 1;
			preloaded = undefined;
			clearDeck();
			// Once `resume()` has answered the context should be running. One that is not is holding the deck
			// silent, which is what a Windows audio device fault (a Bluetooth drop, a default-device switch,
			// sleep) leaves behind, and it is the more useful of the two to name.
			const stage =
				startStage === "MEDIA" && audioContext && audioContext.state !== "running" ? "AUDIO_CONTEXT" : startStage;
			reportFailure({ name: "TimeoutError", code: `STALLED_ON_${stage}` });
			set({ status: "error", positionSeconds: 0, errorMessage: messages().shell.playbackTimeout });
		}, PLAY_START_TIMEOUT_MS);
	}

	/** Schedules the switch onto the preloaded deck for just before the active one runs out. */
	function armHandoff(element: HTMLAudioElement) {
		if (handoffTimer !== undefined || !preloaded || state.playback.status !== "playing") return;
		const remaining = element.duration - element.currentTime;
		if (!Number.isFinite(remaining) || remaining > HANDOFF_ARM_SECONDS) return;
		handoffTimer = setTimeout(
			() => {
				handoffTimer = undefined;
				// A seek into the last seconds arms this at the target while the deck still waits for that
				// range, so the deck may be further from its end than planned: measured again, not trusted.
				if ((element.duration - element.currentTime) * 1000 > SWITCH_LEAD_MS + HANDOFF_SLACK_MS) {
					return armHandoff(element);
				}
				// `play` runs synchronously as far as the deck it leaves, so the flag is read there.
				handoff = true;
				move("next", true);
				handoff = false;
			},
			Math.max(0, remaining * 1000 - SWITCH_LEAD_MS)
		);
	}

	async function play(track?: Track, queue?: Track[], context?: QueueContext) {
		ensureGraph();
		// Read on this tick and cleared here, so every other way into `play` is a press in the app and
		// announces nothing. `move` sets it immediately before the call, and nothing awaits in between.
		const unwatched = unwatchedMove;
		unwatchedMove = false;
		// Whatever asked for this track wins over a handoff still waiting on the old one, and this is
		// also what keeps the armed timer from advancing a second time when `ended` beat it there.
		clearHandoff();
		const current = track ?? state.playback.currentTrack;
		if (!current) return;
		adoptOffer();
		const nextQueue = queue ?? state.playback.queue;
		// Identity first, so duplicate tracks in a playlist resolve to the row that was clicked.
		const found = nextQueue.indexOf(current);
		const index =
			found >= 0
				? found
				: Math.max(
						0,
						nextQueue.findIndex((item) => item.id === current.id)
					);

		// Resuming the deck that already holds this track is just a resume. Re-resolving it would
		// tear the source down and reload it, which is what made a pause/play look like a restart.
		// The `src` check is what keeps a restored session out of here: `start()` reinstates the
		// track paused at its position, but no deck was ever loaded, so there is nothing to resume.
		if (
			!track &&
			state.playback.status === "paused" &&
			current.id === state.playback.currentTrack?.id &&
			elements[active]?.src &&
			reusable(active) &&
			!preloaded?.restored
		) {
			// It ran out while the next one was still resolving: starting it again would replay it.
			if (drained && (preloaded || preloading?.token === generation)) return move("next");
			const token = renewGeneration();
			set({ status: "loading", errorMessage: undefined });
			armLoadingTimeout(token);
			try {
				startStage = "AUDIO_CONTEXT";
				await audioContext?.resume();
				if (token !== generation) return;
				startStage = "MEDIA";
				// `active` can move while this awaits, and a superseded start must only stop its own deck.
				const deck = active;
				await elements[deck].play();
				if (token !== generation) return elements[deck].pause();
				begin(current);
				// One that failed, or was never asked for because the start was cancelled, is asked for now.
				refreshPreload();
			} catch (error) {
				if (token !== generation) return;
				reportFailure(error);
				const reason = error instanceof Error ? `${error.name}: ${error.message}` : messages().shell.unknownFailure;
				set({ status: "error", errorMessage: reason });
			} finally {
				if (token === generation) clearLoadingTimeout();
			}
			return;
		}

		// Whatever the outgoing track reached is its final position, and this is the only place that
		// sees it: `setPosition` below resets the clock, and every departure funnels through here. The
		// gapless handoff arrives about SWITCH_LEAD_MS before the deck drains and never off `ended`.
		const outgoing = state.playback.currentTrack;
		// Only a track that played here: a restored one skipped unheard was reported by the run that played
		// it, possibly under another account.
		if (outgoing && outgoing.id !== current.id && outgoing.id === heard && position > 0) report(outgoing.id, position);

		const token = ++generation;
		// A restored track of another quality was never heard, so it can be resolved again at no cost.
		const fastPath =
			preloaded?.track.id === current.id &&
			reusable(preloaded.deck) &&
			!(preloaded.restored && preloaded.quality !== settings.quality)
				? preloaded
				: undefined;
		// Without an argument this is the same play going on, on a fresh source: not another one to report.
		if (track || heard !== current.id) unreported = true;
		drained = false;
		// Consumed on this tick, whichever path is taken: a `move` landing while this start still awaits
		// would otherwise decide the same preload again and replay the track it just started.
		preloaded = undefined;
		preloading = undefined;
		preloadRetryAt = undefined;
		preloadFailures = 0;
		// A handoff starts the next deck before the current track has finished, so the deck it leaves
		// is left running and plays its own tail out under the new one. Every other switch stops it.
		// Nothing else claims that deck in the meantime: `preloadNext` only reaches it after a resolve,
		// which is a network round trip and so always longer than the lead.
		if (!handoff || !fastPath) elements[active]?.pause();
		active = fastPath?.deck ?? active;
		// The slow path still holds the outgoing source here, and a pause before `prepare` writes the new
		// one would otherwise let the paused fast path resume the old track under the new one's title.
		if (!fastPath) preparedAt[active] = 0;
		if (fastPath) setGain(active);
		// Resuming the current track without an explicit argument keeps the live playhead. The snapshot's
		// `positionSeconds` is not it: `timeupdate` and `pause` never write there, so a fresh source for a
		// track paused minutes in would otherwise start back where the session was restored.
		restoreTo = !track && current.id === state.playback.currentTrack?.id ? position : 0;
		setPosition(restoreTo);
		// A preloaded element is not always at 0: the restored one sits at the restored position, and
		// one that already played sits wherever it stopped. Guarded so a gapless handoff never seeks.
		if (fastPath && elements[active].currentTime !== restoreTo) elements[active].currentTime = restoreTo;
		set({
			currentTrack: current,
			context: context ?? state.playback.context,
			queue: nextQueue.length ? nextQueue : [current],
			queueIndex: index,
			status: "loading",
			positionSeconds: restoreTo,
			errorMessage: undefined,
		});
		// A preloaded deck loaded its media, and so fired its `durationchange`, while it was still the
		// idle one and this track was not yet current: becoming active fires nothing more. So the
		// length is read off it here, or every track reached through the gapless handoff keeps the
		// zero upstream gave it, which pins the seek bar at the start for the whole song.
		if (fastPath) syncDuration(elements[active]);
		// The preloaded deck starts on this tick. Everything awaited below, the settings round trip and
		// the render of the track change React slips in while it waits, took about half the handoff
		// lead when measured, which is what left a gap between two tracks whenever the page was busy.
		const started = fastPath ? elements[active].play() : undefined;
		started?.catch(() => undefined);
		armLoadingTimeout(token);

		try {
			// Settings are read here, not held in engine state, because the settings page writes them
			// straight to the store and has no other way back into the engine.
			startStage = "SETTINGS";
			const stored = await getBridge()?.local.load();
			if (token !== generation) return;
			// Without a bridge there is nothing to resolve media against, so this cannot play.
			if (!stored) return set({ status: "error", errorMessage: messages().shell.noBridge });
			settings = stored.settings;
			startStage = "RESOLVE";
			const preparing = fastPath ?? prepare(current, active, () => token === generation);
			// Asked for alongside this start rather than after it, and only once this track's own resolve
			// is on its way, so a track sought to its end right after a slow start still finds its
			// successor ready, or at least already resolving.
			refreshPreload();
			// Only a store written behind the engine's back finds a started deck at another level.
			if (fastPath && gainsDb[active] !== gainFor(loudness[active], settings)) setGain(active);
			if (!(await preparing) || token !== generation) return;
			startStage = "AUDIO_CONTEXT";
			await audioContext?.resume();
			if (token !== generation) return;
			startStage = "MEDIA";
			const deck = active;
			await (started ?? elements[deck].play());
			if (token !== generation) return elements[deck].pause();
			begin(current);
			void persist();
			// Repeat "one" advances on its own onto the track already playing, which is not news.
			if (unwatched && current.id !== outgoing?.id) announce(current);
		} catch (error) {
			if (token !== generation) return;
			if (error instanceof Unavailable) return skipUnavailable(current, error.message, unwatched);
			// Swallowing this is what made playback failures undiagnosable, so the reason is kept.
			const reason = error instanceof Error ? `${error.name}: ${error.message}` : messages().shell.unknownFailure;
			reportFailure(error);
			set({ status: "error", errorMessage: reason });
		} finally {
			if (token === generation) clearLoadingTimeout();
		}
	}

	/**
	 * A track upstream refused is passed over rather than stopping the queue on it, the way YouTube
	 * Music skips a greyed-out row. The toast is the only place its reason shows once the next track
	 * is playing. With nothing playable after it, it stays the current track and says why.
	 */
	function skipUnavailable(track: Track, reason: string, unwatched: boolean) {
		const m = messages();
		const { queue, queueIndex, repeat, shuffle } = state.playback;
		if (nextPlayableIndex(queue, queueIndex, repeat, "next", random, shuffle, playable).shouldStop) {
			set({ status: "error", errorMessage: reason });
			return;
		}
		toast.add({ title: m.shell.trackUnavailable(track.title), description: reason });
		move("next", unwatched);
	}

	function pause() {
		clearHandoff();
		clearLoadingTimeout();
		if (state.playback.status === "playing") settledAt = Date.now();
		if (state.playback.status === "loading") renewGeneration();
		elements[active]?.pause();
		set({ status: "paused" });
		void persist();
	}

	function move(direction: "next" | "previous", unwatched = false) {
		const { queueIndex, queue, repeat, shuffle } = state.playback;
		// The preload already decided what follows, and with shuffle on that decision was a die roll:
		// rolling a second one here would land somewhere else and throw the prepared deck away.
		const decided =
			// The restored preload holds the current row on the active deck, so it decides nothing.
			direction === "next" && preloaded && !preloaded.restored && queue[preloaded.index]?.id === preloaded.track.id
				? preloaded.index
				: undefined;
		const result =
			decided === undefined
				? nextPlayableIndex(queue, queueIndex, repeat, direction, random, shuffle, playable)
				: { index: decided, shouldStop: false };
		if (result.shouldStop && direction === "next") {
			// Reaching here at all means the extension `preloadNext` fired a track ago has not landed,
			// so the deck has drained with nothing to move to: pausing is the honest state right now,
			// and it is also what a listener who is watching sees stop. The in-flight promise is then
			// awaited rather than a fresh one started, since a second call would be a second radio for
			// one seed, and a settled `false` is an answer already given. `unwatched` is carried through
			// the re-entry so the track the queue reached on its own still announces itself.
			pause();
			const token = generation;
			void extending?.done.then((grew) => {
				if (grew && token === generation) move("next", unwatched);
			});
			return;
		}
		const track = queue[result.index];
		if (!track) return;
		unwatchedMove = unwatched;
		void play(track, queue);
	}

	/**
	 * Leaves the active deck holding nothing. `play` treats a loaded deck as proof that it holds the
	 * current track and resumes it instead of resolving (see the paused fast path above), so a queue
	 * edit that changes which track is current has to say that the deck no longer does.
	 *
	 * A preload naming this deck is stale for the same reason, and only `start` mints one: it prepares
	 * the restored track on the active deck rather than the idle one. Left standing, replaying that
	 * track after a queue edit takes the fast path onto an element holding nothing at all.
	 */
	function clearDeck() {
		// Cancels whatever is still resolving, the restored prepare included, so it cannot load the old
		// track back into the deck this just emptied.
		generation += 1;
		clearHandoff();
		if (preloaded?.deck === active) preloaded = undefined;
		const element = elements[active];
		element?.pause();
		element?.removeAttribute("src");
		element?.load();
		setPosition(0);
	}

	/**
	 * Adds to the queue in place, the one thing `play` cannot do: it replaces the queue and reloads a
	 * deck. Copies go in because `play` resolves a click to a row by identity before it falls back to
	 * the id, so the same object twice over would make the second copy play the first.
	 *
	 * ponytail: with shuffle on, "next" is not honoured. `nextQueueIndex` picks a random offset before
	 * it ever looks at `index + 1`, so an inserted track is only one candidate among the rest. Honouring
	 * it means holding a shuffled order instead of rolling a die on every move.
	 */
	function enqueue(tracks: Track[], at: "next" | "end") {
		const copies = tracks.map((track) => ({ ...track }));
		const [first] = copies;
		if (!first) return;
		const { queue, queueIndex, currentTrack } = state.playback;
		// With nothing playing there is no "next" to insert before, so this is just a play.
		if (!currentTrack) {
			void play(first, copies);
			return;
		}
		adoptOffer();
		const cut = at === "next" ? queueIndex + 1 : queue.length;
		update({ queue: [...queue.slice(0, cut), ...copies, ...queue.slice(cut)] });
		refreshPreload();
	}

	/**
	 * Swaps the queue under the track already playing, the other thing `play` cannot do. A radio
	 * seeded off the current song opens on that song, so handing the result to `play` reloaded the
	 * deck and restarted it under the listener for no change of track at all. Only the rows, the index
	 * into them and the context change here; the deck plays on untouched.
	 *
	 * The prepared deck belongs to the queue being replaced, so the new next row is prepared in its place,
	 * which is what keeps the handoff at the end of this track gapless.
	 */
	function setQueue(queue: Track[], context?: QueueContext) {
		const current = state.playback.currentTrack;
		if (!current || !queue.length) return;
		adoptOffer();
		// A queue that does not hold what is playing would leave the index pointing at someone else's
		// row, so the current track heads it. Every caller so far passes a queue that opens on it.
		const found = queue.findIndex((item) => item.id === current.id);
		const rows = found >= 0 ? queue : [current, ...queue];
		update({ queue: rows, queueIndex: Math.max(0, found), context: context ?? state.playback.context });
		refreshPreload();
	}

	/**
	 * Drops one row. Every branch below is about the track that was playing, which is the whole
	 * difficulty: removing any other row is arithmetic, while removing the current one has to decide
	 * what plays next without letting `play`, which always plays, start a paused session.
	 */
	function dequeue(index: number) {
		const { queue, queueIndex, repeat, status } = state.playback;
		if (!queue[index]) return;
		adoptOffer();
		const next = queue.filter((_, position) => position !== index);
		if (index !== queueIndex) {
			update({ queue: next, queueIndex: index < queueIndex ? queueIndex - 1 : queueIndex });
			refreshPreload();
			return;
		}

		// The successor slid into the vacated index, so that is what follows. Removing the last row
		// wraps only if the queue repeats.
		const nextIndex = queueIndex < next.length ? queueIndex : repeat === "all" ? 0 : -1;
		const upcoming = nextIndex >= 0 ? next[nextIndex] : undefined;
		if (!upcoming) {
			clearDeck();
			update({ queue: next, queueIndex: -1, currentTrack: undefined, status: "idle", positionSeconds: 0 });
			return;
		}
		if (status === "playing") {
			void play(upcoming, next);
			return;
		}
		clearDeck();
		update({ queue: next, queueIndex: nextIndex, currentTrack: upcoming, positionSeconds: 0, status: "paused" });
	}

	/**
	 * Puts a paused session in the player without playing it: a restored one at startup, another device's
	 * queue, or this device's own again. The track is prepared on the active deck, so the press that
	 * starts it does no network work.
	 */
	function restore(playback: PlaybackSnapshot, seconds: number, offer?: string) {
		state = {
			playback: {
				...playback,
				// Sessions are always restored paused, never mid-playback.
				status: playback.currentTrack ? "paused" : "idle",
				errorMessage: undefined,
				positionSeconds: seconds,
			},
			gainDb: 0,
			offer,
		};
		emit();
		setPosition(seconds);
		restoreTo = seconds;
		const { currentTrack: track, queueIndex: index } = playback;
		if (!track) return;
		const token = generation;
		const deck = active;
		void prepare(track, deck, () => token === generation)
			.then((quality) => {
				if (quality && token === generation) preloaded = { track, index, deck, quality, restored: true };
			})
			.catch(() => undefined);
	}

	/** Empties the player for another session. What either deck holds or is resolving belongs to the old one. */
	function vacate() {
		clearDeck();
		preloaded = undefined;
		preloading = undefined;
		preloadRetryAt = undefined;
		drained = false;
	}

	function offer(next: DeviceQueue) {
		const track = next.queue[next.queueIndex];
		const { status, currentTrack } = state.playback;
		if (!ready || !track || !["paused", "idle"].includes(status) || next.startedAt <= settledAt) return;
		// The same play seen again, further on: nothing to load, only the playhead to move.
		if (held?.startedAt === next.startedAt && currentTrack?.id === track.id) {
			// Unless the listener has already moved it, which says where they want to go on from.
			const untouched = Math.abs(position - held.offeredAt) < 1;
			if (untouched && held.offeredAt !== next.positionSeconds) seek(next.positionSeconds);
			held.offeredAt = next.positionSeconds;
			return;
		}
		// A later offer takes the place of the first, and the session kept aside stays this device's.
		const own = held ?? { playback: state.playback, position, heard };
		held = { ...own, startedAt: next.startedAt, offeredAt: next.positionSeconds };
		heard = undefined;
		vacate();
		const { queue, queueIndex } = next;
		restore(
			{ ...state.playback, queue, queueIndex, currentTrack: track, context: undefined },
			next.positionSeconds,
			next.label
		);
	}

	function dismissOffer() {
		if (!held) return;
		const own = held;
		vacate();
		held = undefined;
		heard = own.heard;
		settledAt = Math.max(Date.now(), own.startedAt);
		restore(ownPlayback(own.playback), own.position);
		void persist();
	}

	/** The offered queue is this device's from here on, and what it stood in for is left like any other track. */
	function adoptOffer() {
		if (!held) return;
		const own = held;
		held = undefined;
		const left = own.playback.currentTrack;
		if (left && left.id === own.heard && own.position > 0) report(left.id, own.position);
		settledAt = Math.max(Date.now(), own.startedAt);
		state = { ...state, offer: undefined };
		update({});
	}

	function seek(seconds: number) {
		// The armed handoff was timed against the old playhead; the next `timeupdate` re-arms it.
		clearHandoff();
		const element = elements[active];
		if (element?.src) element.currentTime = seconds;
		// A track that ran out has stopped its deck, which a seek alone does not start again.
		if (drained && state.playback.status === "playing") void element.play().catch(() => undefined);
		drained = false;
		// A source still loading resets the element when its metadata lands, so the seek is carried over
		// to it rather than written onto the element being replaced and lost.
		restoreTo = state.playback.status === "loading" ? seconds : 0;
		setPosition(seconds);
		set({ positionSeconds: seconds });
	}

	function settingsChanged(next: Settings) {
		const requality = next.quality !== settings.quality;
		settings = next;
		// A track still on its way to its first sample has no level yet to keep.
		if (state.playback.status === "loading" && unreported) setGain(active);
		if (!requality) return;
		// One still resolving in the old quality is not worth waiting for.
		if (preloading?.token === generation) preloadRow(preloading.index);
		else refreshPreload();
	}

	function update(patch: Partial<PlaybackSnapshot>) {
		set(patch);
		void persist();
	}

	return {
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		getSnapshot: () => state,
		subscribePosition(listener) {
			positionListeners.add(listener);
			return () => positionListeners.delete(listener);
		},
		getPosition: () => position,
		getLivePosition: () => (state.playback.status === "playing" ? elements[active].currentTime : position),

		start() {
			// StrictMode and an early shortcut share one startup, and commands await the restored track.
			return (startPromise ??= (async () => {
				const bridge = getBridge();
				const stored = await (bridge?.local.load() ?? Promise.resolve(defaultState()));
				settings = stored.settings;
				settledAt = stored.playback.settledAt ?? 0;
				restore(stored.playback, stored.playback.positionSeconds);
				ready = true;
				persistTimer = setInterval(() => {
					if (state.playback.status === "playing") void persist();
				}, PERSIST_INTERVAL_MS);
			})());
		},

		dispose() {
			clearInterval(persistTimer);
			waitTimers.forEach((timer) => clearTimeout(timer));
			clearHandoff();
			clearLoadingTimeout();
			clearTimeout(contextTimer);
			elements.forEach((element) => element.pause());
			void audioContext?.close();
			listeners.clear();
			positionListeners.clear();
			ready = false;
			startPromise = undefined;
		},

		play,
		enqueue,
		setQueue,
		dequeue,
		offer,
		dismissOffer,
		settingsChanged,
		pause,
		toggle: () => (["playing", "loading"].includes(state.playback.status) ? pause() : void play()),
		next: (unwatched) => move("next", unwatched),
		// Past the grace window, "previous" restarts the loaded track instead of leaving it.
		previous: (unwatched) =>
			position > PREVIOUS_RESTART_SECONDS && elements[active]?.src ? seek(0) : move("previous", unwatched),

		seek,

		setVolume(volume) {
			master?.gain.setValueAtTime(volumeGain(volume), audioContext?.currentTime ?? 0);
			update({ volume });
		},

		toggleShuffle() {
			update({ shuffle: !state.playback.shuffle });
			refreshPreload(state.playback.shuffle && state.playback.repeat !== "one");
		},

		cycleRepeat() {
			update({
				repeat: state.playback.repeat === "off" ? "all" : state.playback.repeat === "all" ? "one" : "off",
			});
			refreshPreload();
		},
	};
}
