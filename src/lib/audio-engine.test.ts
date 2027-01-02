import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "#/components/ui/toast";
import { createAudioEngine, type AudioEngineDeps } from "#/lib/audio-engine";
import { isUnavailable } from "#/lib/unavailable";
import type { DeviceQueue, NixieBridge, PersistedState, Track } from "#/shared/contracts";
import { defaultState } from "#/shared/defaults";

const track = (id: string, durationSeconds = 200): Track => ({
	id,
	title: `Track ${id}`,
	artists: [{ id: "a1", name: "Artist" }],
	durationSeconds,
});

class FakeAudio {
	src = "";
	preload = "";
	currentTime = 0;
	duration = Number.NaN;
	paused = true;
	played = 0;
	loaded = 0;
	private handlers = new Map<string, Set<() => void>>();

	addEventListener(type: string, handler: () => void) {
		(this.handlers.get(type) ?? this.handlers.set(type, new Set()).get(type)!).add(handler);
	}

	dispatch(type: string) {
		this.handlers.get(type)?.forEach((handler) => handler());
	}

	load() {
		this.loaded += 1;
	}

	removeAttribute(name: string) {
		if (name === "src") this.src = "";
	}

	async play() {
		this.played += 1;
		this.paused = false;
	}

	pause() {
		this.paused = true;
	}
}

interface Harness {
	engine: ReturnType<typeof createAudioEngine>;
	audio: [FakeAudio, FakeAudio];
	gains: { value: number }[];
	log: string[];
	resolve: ReturnType<typeof vi.fn>;
	position: ReturnType<typeof vi.fn>;
	notify: ReturnType<typeof vi.fn>;
	rendererError: ReturnType<typeof vi.fn>;
	/** The context the engine built on its first play, once it has. */
	audioContext: () => (EventTarget & { state: string }) | undefined;
	command: ReturnType<typeof vi.fn>;
	query: ReturnType<typeof vi.fn>;
	saved: PersistedState[];
	stored: PersistedState;
}

function harness(
	options: {
		resolveDelay?: number;
		/** How long the settings round trip to main takes. */
		loadDelay?: number;
		withoutMusic?: boolean;
		radio?: Track[];
		radioDelay?: number;
		/** Track ids upstream refuses, answered with this reason. */
		refuse?: string[];
		random?: () => number;
		context?: { state?: AudioContextState; resume?: () => Promise<void> };
	} = {}
): Harness {
	const audio: [FakeAudio, FakeAudio] = [new FakeAudio(), new FakeAudio()];
	const gains: { value: number }[] = [];
	const log: string[] = [];
	const saved: PersistedState[] = [];
	const position = vi.fn();
	const notify = vi.fn(async () => {});
	const rendererError = vi.fn(async () => {});
	const stored = defaultState();
	let created = 0;
	let audioContext: (EventTarget & { state: string }) | undefined;

	const resolve = vi.fn(async (trackId: string) => {
		if (options.resolveDelay) await new Promise((done) => setTimeout(done, options.resolveDelay));
		if (options.refuse?.includes(trackId)) return { unavailable: "Not available in your country" };
		return {
			url: `nixie://app/media/${trackId}`,
			fingerprint: { itag: 251, mimeType: "audio/webm", codec: "opus", bitrate: 128000, durationMs: 200000 },
			integratedLufs: -8,
		};
	});

	const command = vi.fn(async () => ({ ok: true as const }));
	// Autoplay's radio. Answers nothing by default, so a test that says nothing about autoplay still
	// runs out of queue exactly as it did before it existed.
	const query = vi.fn(async () => {
		if (options.radioDelay) await new Promise((done) => setTimeout(done, options.radioDelay));
		return { items: options.radio ?? [] };
	});
	const bridge = {
		local: {
			rendererError,
			load: async () => {
				if (options.loadDelay) await new Promise((done) => setTimeout(done, options.loadDelay));
				return structuredClone(stored);
			},
			save: async (state: PersistedState) => {
				saved.push(state);
			},
		},
		player: { resolve, position, notify },
		// A bridge with no music surface is the shape this ran against before history reporting, and
		// playback has to survive it: the report is optional the whole way down.
		...(options.withoutMusic ? {} : { music: { command, query } }),
	} as unknown as NixieBridge;

	const makeGain = () => {
		const node = {
			value: 1,
			gain: {
				value: 1,
				setValueAtTime(value: number) {
					node.value = value;
					log.push(`gain:${gains.indexOf(node)}=${value.toFixed(4)}`);
				},
			},
			connect: (target: unknown) => target,
		};
		return node;
	};

	const deps: AudioEngineDeps = {
		bridge,
		random: options.random ?? (() => 0),
		createAudio: () => audio[created++] as unknown as HTMLAudioElement,
		createAudioContext: () =>
			(audioContext = Object.assign(new EventTarget(), {
				currentTime: 0,
				state: "running",
				destination: {},
				createGain: () => {
					const node = makeGain();
					// The first gain node built is the master bus, the next two are the decks.
					if (gains.length < 3) gains.push(node);
					return node;
				},
				createMediaElementSource: () => ({ connect: (target: unknown) => target }),
				resume: async () => {},
				close: async () => {},
				...options.context,
			})) as unknown as AudioContext,
	};

	// Patch play/pause so ordering against gain writes is observable.
	audio.forEach((element, index) => {
		const original = element.play.bind(element);
		element.play = async () => {
			log.push(`play:${index}`);
			await original();
		};
	});

	return {
		rendererError,
		audioContext: () => audioContext,
		engine: createAudioEngine(deps),
		audio,
		gains,
		log,
		resolve,
		position,
		notify,
		command,
		query,
		saved,
		stored,
	};
}

describe("audio engine", () => {
	beforeEach(() => {
		vi.useRealTimers();
	});

	it("fixes gain on the target deck before playback starts", async () => {
		const { engine, log } = harness();
		await engine.start();
		const queue = [track("t1"), track("t2")];
		await engine.play(queue[0], queue);

		// -14 - (-8) = -6 dB of attenuation for a track YouTube measured at -8 LUFS.
		expect(engine.getSnapshot().gainDb).toBeCloseTo(-6, 5);
		const gainWrite = log.findIndex((entry) => entry.startsWith("gain:1"));
		const playCall = log.indexOf("play:0");
		expect(gainWrite).toBeGreaterThanOrEqual(0);
		expect(gainWrite).toBeLessThan(playCall);
	});

	it("reads the normalization setting fresh on every play", async () => {
		const { engine, stored, log } = harness();
		await engine.start();
		const queue = [track("t1")];
		await engine.play(queue[0], queue);
		expect(engine.getSnapshot().gainDb).toBeCloseTo(-6, 5);
		const writes = log.filter((entry) => entry.startsWith("gain:")).length;

		// The settings page writes straight to the store, so nothing notifies the engine. The gain
		// of the deck already playing stays put; the next prepare picks the new setting up.
		stored.settings.normalization = "off";
		expect(log.filter((entry) => entry.startsWith("gain:")).length).toBe(writes);

		await engine.play(queue[0], queue);
		expect(engine.getSnapshot().gainDb).toBe(0);
	});

	it("corrects the gain of a preloaded deck when the store changed unannounced", async () => {
		const { engine, audio, stored, resolve } = harness();
		await engine.start();
		const queue = [track("t1"), track("t2")];
		await engine.play(queue[0], queue);
		await vi.waitFor(() => expect(audio[1].src).toContain("t2"));
		await Promise.resolve();
		const resolvedBefore = resolve.mock.calls.length;

		stored.settings.normalization = "off";
		await engine.play(queue[1], queue);

		// The source is right whatever the level, so the deck keeps it: loading it again would start the
		// track a second time under the listener.
		expect(resolve.mock.calls.length).toBe(resolvedBefore);
		expect(engine.getSnapshot().gainDb).toBe(0);
	});

	it("reports a confirmed start, and nothing when the start failed", async () => {
		const { engine, command, resolve, rendererError } = harness();
		await engine.start();
		await engine.play(track("t1"), [track("t1")]);
		expect(command).toHaveBeenCalledExactlyOnceWith({ type: "history", trackId: "t1", positionSeconds: 0 });

		command.mockClear();
		resolve.mockRejectedValueOnce(new TypeError("private URL and track name", { cause: { code: "ECONNRESET" } }));
		await engine.play(track("t2"), [track("t2")]);
		expect(engine.getSnapshot().playback.status).toBe("error");
		expect(command).not.toHaveBeenCalled();
		expect(rendererError).toHaveBeenCalledExactlyOnceWith("playback", {
			name: "TypeError",
			code: "ECONNRESET",
			status: undefined,
		});
	});

	it("reports the outgoing track's final position before the next one starts", async () => {
		const { engine, audio, command } = harness();
		await engine.start();
		const queue = [track("t1"), track("t2")];
		await engine.play(queue[0], queue);
		await vi.waitFor(() => expect(audio[1].src).toContain("t2"));
		command.mockClear();

		audio[0].duration = 200;
		audio[0].currentTime = 199.95;
		audio[0].dispatch("timeupdate");
		await vi.waitFor(() => expect(command).toHaveBeenCalledTimes(2));

		// The end of the outgoing track and the start of the incoming one, in that order. Nothing else
		// sees the final position: the next play resets the clock before anything can read it.
		expect(command.mock.calls.map(([request]) => request)).toEqual([
			{ type: "history", trackId: "t1", positionSeconds: 199.95 },
			{ type: "history", trackId: "t2", positionSeconds: 0 },
		]);
	});

	it("reports nothing for a restored track skipped before it played", async () => {
		const { engine, command, stored } = harness();
		stored.playback.currentTrack = track("t1");
		stored.playback.queue = [track("t1"), track("t2")];
		stored.playback.queueIndex = 0;
		stored.playback.positionSeconds = 42;
		await engine.start();
		engine.next();
		await vi.waitFor(() => expect(command).toHaveBeenCalled());
		expect(command.mock.calls.map(([request]) => request)).toEqual([
			{ type: "history", trackId: "t2", positionSeconds: 0 },
		]);
	});

	it("reports nothing for a pause and resume of the track already playing", async () => {
		const { engine, command } = harness();
		await engine.start();
		await engine.play(track("t1"), [track("t1")]);
		command.mockClear();

		engine.toggle();
		engine.toggle();
		await vi.waitFor(() => expect(engine.getSnapshot().playback.status).toBe("playing"));
		expect(command).not.toHaveBeenCalled();
	});

	it("plays against a bridge that offers no music surface at all", async () => {
		const { engine } = harness({ withoutMusic: true });
		await engine.start();
		await engine.play(track("t1"), [track("t1")]);
		expect(engine.getSnapshot().playback.status).toBe("playing");
	});

	it("toggles in place, without re-resolving the track it is already holding", async () => {
		const { engine, audio, resolve } = harness();
		await engine.start();
		const queue = [track("t1")];
		await engine.play(queue[0], queue);
		const resolvedBefore = resolve.mock.calls.length;
		const playedBefore = audio[0].played;

		engine.toggle();
		expect(engine.getSnapshot().playback.status).toBe("paused");

		engine.toggle();
		await vi.waitFor(() => expect(engine.getSnapshot().playback.status).toBe("playing"));
		// Resuming must not reload the source: that is what made a pause look like a restart.
		expect(resolve.mock.calls.length).toBe(resolvedBefore);
		expect(audio[0].played).toBe(playedBefore + 1);
	});

	it("cancels an optimistic play when Space is pressed again while media loads", async () => {
		const { engine, audio } = harness({ resolveDelay: 20 });
		await engine.start();
		const playing = engine.play(track("t1"), [track("t1")]);
		expect(engine.getSnapshot().playback.status).toBe("loading");

		engine.toggle();
		expect(engine.getSnapshot().playback.status).toBe("paused");
		await playing;
		expect(engine.getSnapshot().playback.status).toBe("paused");
		expect(audio[0].paused).toBe(true);
	});

	it("bounds a stalled media start and resolves a fresh stream on retry", async () => {
		vi.useFakeTimers();
		const { engine, audio, resolve, rendererError } = harness();
		await engine.start();
		audio[0].play = vi.fn(() => {
			audio[0].paused = false;
			return new Promise<void>(() => undefined);
		});

		void engine.play(track("t1"), [track("t1")]);
		await vi.advanceTimersByTimeAsync(0);
		expect(audio[0].src).toContain("t1");

		await vi.advanceTimersByTimeAsync(15_000);
		expect(engine.getSnapshot().playback).toMatchObject({
			status: "error",
			positionSeconds: 0,
			errorMessage: "Playback did not start within 15 seconds",
		});
		expect(rendererError).toHaveBeenCalledWith("playback", { name: "TimeoutError", code: "STALLED_ON_MEDIA" });
		expect(audio[0].src).toBe("");

		audio[0].play = async () => {
			audio[0].played += 1;
			audio[0].paused = false;
		};
		await engine.play();
		expect(resolve).toHaveBeenCalledTimes(2);
		expect(engine.getSnapshot().playback.status).toBe("playing");
	});

	it("names the step a timed-out start was still waiting on", async () => {
		vi.useFakeTimers();
		const never = () => new Promise<never>(() => undefined);
		const stalls = [
			{ code: "STALLED_ON_RESOLVE", setup: (h: Harness) => h.resolve.mockImplementation(never) },
			{ code: "STALLED_ON_AUDIO_CONTEXT", context: { resume: never } },
			// The element never starts because the context under it stopped rendering.
			{
				code: "STALLED_ON_AUDIO_CONTEXT",
				context: { state: "suspended" as const },
				setup: (h: Harness) => (h.audio[0].play = never),
			},
		];
		for (const stall of stalls) {
			const h = harness({ context: stall.context });
			await h.engine.start();
			stall.setup?.(h);
			void h.engine.play(track("t1"), [track("t1")]);
			await vi.advanceTimersByTimeAsync(15_000);
			expect(h.rendererError).toHaveBeenCalledWith("playback", { name: "TimeoutError", code: stall.code });
			h.engine.dispose();
		}
	});

	it("logs an audio context that faults under a playing deck", async () => {
		const { engine, audioContext, rendererError } = harness();
		await engine.start();
		await engine.play(track("t1"), [track("t1")]);
		const context = audioContext()!;
		context.dispatchEvent(new Event("error"));
		context.state = "suspended";
		context.dispatchEvent(new Event("statechange"));
		context.state = "running";
		context.dispatchEvent(new Event("statechange"));
		expect(rendererError.mock.calls).toEqual([
			["playback", { name: "Error", code: "AUDIO_CONTEXT_ERROR" }],
			["playback", { name: "Error", code: "AUDIO_CONTEXT_SUSPENDED" }],
		]);
	});

	it("logs a playing deck that waits for data too long, and not one that recovers", async () => {
		vi.useFakeTimers();
		const { engine, audio, rendererError } = harness();
		await engine.start();
		await engine.play(track("t1"), [track("t1")]);

		audio[0].dispatch("waiting");
		await vi.advanceTimersByTimeAsync(4000);
		audio[0].dispatch("playing");
		await vi.advanceTimersByTimeAsync(5000);
		expect(rendererError).not.toHaveBeenCalled();

		audio[0].dispatch("waiting");
		await vi.advanceTimersByTimeAsync(5000);
		expect(rendererError).toHaveBeenCalledExactlyOnceWith("playback", { name: "Error", code: "MEDIA_WAITING" });
	});

	it("publishes the live playhead without waiting for the disk interval", async () => {
		const { engine, audio, position } = harness();
		await engine.start();
		await engine.play(track("t1"), [track("t1")]);
		position.mockClear();

		audio[0].currentTime = 41.375;
		audio[0].dispatch("timeupdate");

		expect(position).toHaveBeenLastCalledWith(41.375);
	});

	it("plays a preloaded track from the other deck without resolving it again", async () => {
		const { engine, audio, resolve } = harness();
		await engine.start();
		const queue = [track("t1"), track("t2")];
		await engine.play(queue[0], queue);
		await vi.waitFor(() => expect(audio[1].src).toContain("t2"));
		await Promise.resolve();
		const resolvedBefore = resolve.mock.calls.length;

		await engine.play(queue[1], queue);

		// Deck 1 already holds t2, and there is nothing after it to preload.
		expect(audio[1].played).toBe(1);
		expect(resolve.mock.calls.length).toBe(resolvedBefore);
		expect(engine.getSnapshot().playback.queueIndex).toBe(1);
	});

	it("starts the preloaded deck before the current track ends and lets its tail play out", async () => {
		const { engine, audio } = harness();
		await engine.start();
		const queue = [track("t1"), track("t2")];
		await engine.play(queue[0], queue);
		await vi.waitFor(() => expect(audio[1].src).toContain("t2"));

		audio[0].duration = 200;
		audio[0].currentTime = 199.95;
		audio[0].dispatch("timeupdate");

		// `ended` never fires: the switch is armed against the boundary instead of reacting to it.
		await vi.waitFor(() => expect(audio[1].played).toBe(1));
		expect(engine.getSnapshot().playback.queueIndex).toBe(1);
		expect(audio[0].paused).toBe(false);
	});

	it("starts the preloaded deck on the tick the handoff fires, before the settings round trip", async () => {
		const { engine, audio } = harness({ loadDelay: 30 });
		await engine.start();
		const queue = [track("t1"), track("t2")];
		await engine.play(queue[0], queue);
		await vi.waitFor(() => expect(audio[1].src).toContain("t2"));
		await vi.waitFor(() => expect(engine.getSnapshot().playback.status).toBe("playing"));
		await new Promise((done) => setTimeout(done, 40));

		audio[0].duration = 200;
		audio[0].currentTime = 199.95;
		audio[0].dispatch("timeupdate");
		await new Promise((done) => setTimeout(done, 5));

		// The settings are still on their way back from main, and the old deck has already drained by
		// the time they land: waiting for them is the gap.
		expect(audio[1].played).toBe(1);
		await vi.waitFor(() => expect(engine.getSnapshot().playback.status).toBe("playing"));
		expect(engine.getSnapshot().playback.currentTrack?.id).toBe("t2");
	});

	it("measures the boundary again when a deck stalled after the handoff was armed", async () => {
		const { engine, audio } = harness();
		await engine.start();
		const queue = [track("t1"), track("t2")];
		await engine.play(queue[0], queue);
		await vi.waitFor(() => expect(audio[1].src).toContain("t2"));
		await new Promise((done) => setTimeout(done, 5));

		// A seek into the last seconds fires `timeupdate` at the target while the deck still waits for
		// that range, so the playhead does not move for a while after the timer was armed.
		audio[0].duration = 200;
		audio[0].currentTime = 199.7;
		audio[0].dispatch("timeupdate");
		await new Promise((done) => setTimeout(done, 260));
		expect(audio[1].played).toBe(0);

		audio[0].currentTime = 199.95;
		await vi.waitFor(() => expect(audio[1].played).toBe(1));
	});

	it("prepares the next track while the current one still resolves", async () => {
		const { engine, resolve } = harness({ resolveDelay: 30 });
		await engine.start();
		const queue = [track("t1"), track("t2")];
		void engine.play(queue[0], queue);
		await new Promise((done) => setTimeout(done, 10));

		expect(resolve.mock.calls.map(([id]) => id)).toEqual(["t1", "t2"]);
	});

	it("waits for a preload still in flight when the track ends rather than resolving it twice", async () => {
		const { engine, audio, resolve } = harness({ resolveDelay: 40 });
		await engine.start();
		const queue = [track("t1"), track("t2"), track("t3")];
		await engine.play(queue[0], queue);
		await vi.waitFor(() => expect(audio[1].src).toContain("t2"));
		await new Promise((done) => setTimeout(done, 5));
		// The gapless start onto t2 asks for t3 as it goes, and t3 is still resolving once t2 plays.
		engine.next();
		// Not `vi.waitFor`, whose polling interval is longer than the resolve still in flight.
		await new Promise((done) => setTimeout(done, 5));
		expect(engine.getSnapshot().playback.status).toBe("playing");

		// Sought to the very end straight away: t2 runs out before t3 has landed.
		audio[1].dispatch("ended");
		await vi.waitFor(() => expect(engine.getSnapshot().playback.currentTrack?.id).toBe("t3"));
		await vi.waitFor(() => expect(engine.getSnapshot().playback.status).toBe("playing"));

		expect(resolve.mock.calls.filter(([id]) => id === "t3")).toHaveLength(1);
		expect(audio[0].src).toContain("t3");
	});

	it("does not start the next track when paused while its preload was still in flight", async () => {
		const { engine, audio } = harness({ resolveDelay: 40 });
		await engine.start();
		const queue = [track("t1"), track("t2"), track("t3")];
		await engine.play(queue[0], queue);
		await vi.waitFor(() => expect(audio[1].src).toContain("t2"));
		await new Promise((done) => setTimeout(done, 5));
		engine.next();
		// Not `vi.waitFor`, whose polling interval is longer than the resolve still in flight.
		await new Promise((done) => setTimeout(done, 5));
		expect(engine.getSnapshot().playback.status).toBe("playing");
		const playedBefore = audio[0].played;

		audio[1].dispatch("ended");
		engine.pause();
		await new Promise((done) => setTimeout(done, 60));

		expect(audio[0].played).toBe(playedBefore);
		expect(engine.getSnapshot().playback.currentTrack?.id).toBe("t2");
		expect(engine.getSnapshot().playback.status).toBe("paused");
	});

	it("preloads the wrap rather than the row past the end when repeat is all", async () => {
		const { engine, audio } = harness();
		await engine.start();
		engine.cycleRepeat();
		const queue = [track("t1"), track("t2")];
		await engine.play(queue[1], queue);

		await vi.waitFor(() => expect(audio[1].src).toContain("t1"));
	});

	it("preloads the track repeat one will replay rather than the row after it", async () => {
		const { engine, audio } = harness();
		await engine.start();
		engine.cycleRepeat();
		engine.cycleRepeat();
		const queue = [track("t1"), track("t2")];
		await engine.play(queue[0], queue);

		await vi.waitFor(() => expect(audio[1].src).toContain("t1"));
	});

	it("discards a preload that lands after a newer play", async () => {
		const { engine, audio, resolve } = harness({ resolveDelay: 20 });
		await engine.start();
		const queue = [track("t1"), track("t2"), track("t3")];
		await engine.play(queue[0], queue);
		// The preload for t2 is in flight on deck 1. Jumping to t3 must not let it land there.
		await engine.play(queue[2], queue);
		const srcAfter = audio.map((element) => element.src);
		await new Promise((done) => setTimeout(done, 60));

		expect(audio.map((element) => element.src)).toEqual(srcAfter);
		expect(resolve).toHaveBeenCalled();
	});

	it("advances on ended from the active deck and ignores the idle deck", async () => {
		const { engine, audio } = harness();
		await engine.start();
		const queue = [track("t1"), track("t2")];
		await engine.play(queue[0], queue);

		audio[1].dispatch("ended");
		expect(engine.getSnapshot().playback.queueIndex).toBe(0);

		audio[0].dispatch("ended");
		await vi.waitFor(() => expect(engine.getSnapshot().playback.queueIndex).toBe(1));
	});

	it("announces a track the queue reached on its own, and nothing a press reached", async () => {
		const { engine, audio, notify } = harness();
		await engine.start();
		const queue = [track("t1"), track("t2"), track("t3")];
		await engine.play(queue[0], queue);

		audio[0].dispatch("ended");
		await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
		expect(notify.mock.calls[0]?.[0]).toMatchObject({ id: "t2" });

		engine.next();
		await vi.waitFor(() => expect(engine.getSnapshot().playback.queueIndex).toBe(2));
		expect(notify).toHaveBeenCalledTimes(1);
	});

	it("announces a move a hardware key reached", async () => {
		const { engine, notify } = harness();
		await engine.start();
		const queue = [track("t1"), track("t2")];
		await engine.play(queue[0], queue);

		engine.next(true);
		await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
		expect(notify.mock.calls[0]?.[0]).toMatchObject({ id: "t2" });
	});

	it("pauses at the end of the queue when repeat is off", async () => {
		const { engine, audio } = harness();
		await engine.start();
		const queue = [track("t1")];
		await engine.play(queue[0], queue);

		audio[0].dispatch("ended");

		expect(engine.getSnapshot().playback.status).toBe("paused");
	});

	it("extends a queue that has run out with a radio seeded off its last track", async () => {
		const { engine, audio, query } = harness({ radio: [track("r1"), track("r2")] });
		await engine.start();
		const queue = [track("t1"), track("t2")];
		await engine.play(queue[1], queue);

		// The extension lands while the last track is still playing, which is what leaves time to
		// preload the row it will hand off to.
		await vi.waitFor(() => expect(engine.getSnapshot().playback.queue).toHaveLength(4));
		expect(query).toHaveBeenCalledExactlyOnceWith({ type: "radio", id: "t2" });

		// r1 may still be resolving here, and the boundary waits for it rather than resolving it again.
		audio[0].dispatch("ended");
		await vi.waitFor(() => expect(engine.getSnapshot().playback.currentTrack?.id).toBe("r1"));
		await vi.waitFor(() => expect(engine.getSnapshot().playback.status).toBe("playing"));
	});

	it("keeps an episode's radio to episodes", async () => {
		const episode = (id: string) => ({ ...track(id), episode: true as const });
		const { engine } = harness({ radio: [track("song"), episode("e2")] });
		await engine.start();
		const queue = [episode("e1")];
		await engine.play(queue[0], queue);

		await vi.waitFor(() => expect(engine.getSnapshot().playback.queue.map((row) => row.id)).toEqual(["e1", "e2"]));
	});

	it("stops at the end of the queue when autoplay is off, without asking for a radio", async () => {
		const { engine, audio, query, stored } = harness({ radio: [track("r1")] });
		stored.settings.autoplay = false;
		await engine.start();
		const queue = [track("t1")];
		await engine.play(queue[0], queue);

		audio[0].dispatch("ended");
		await vi.waitFor(() => expect(engine.getSnapshot().playback.status).toBe("paused"));
		expect(query).not.toHaveBeenCalled();
		expect(engine.getSnapshot().playback.queue).toHaveLength(1);
	});

	it("drops radio rows the queue already holds", async () => {
		const { engine } = harness({ radio: [track("t1"), track("t2"), track("r1")] });
		await engine.start();
		const queue = [track("t1"), track("t2")];
		await engine.play(queue[1], queue);

		// A radio seeded off the last track tends to open on it, and on its neighbours.
		await vi.waitFor(() => expect(engine.getSnapshot().playback.queue).toHaveLength(3));
		expect(engine.getSnapshot().playback.queue.map((item) => item.id)).toEqual(["t1", "t2", "r1"]);
	});

	it("pauses rather than erroring when the radio will not load", async () => {
		const { engine, audio, query } = harness();
		query.mockRejectedValue(new Error("no radio"));
		await engine.start();
		const queue = [track("t1")];
		await engine.play(queue[0], queue);

		audio[0].dispatch("ended");
		await vi.waitFor(() => expect(query).toHaveBeenCalled());
		expect(engine.getSnapshot().playback.status).toBe("paused");
		expect(engine.getSnapshot().playback.queue).toHaveLength(1);
	});

	it("asks for one radio when the boundary is reached before the extension lands", async () => {
		const { engine, audio, query } = harness({ radio: [track("r1"), track("r2")], radioDelay: 20 });
		await engine.start();
		const queue = [track("t1")];
		await engine.play(queue[0], queue);

		// The deck drains with the fetch still in flight, so this is the race path: it pauses, waits on
		// the promise the preload already started, and resumes onto what it appended.
		audio[0].dispatch("ended");
		expect(engine.getSnapshot().playback.status).toBe("paused");

		await vi.waitFor(() => expect(engine.getSnapshot().playback.status).toBe("playing"));
		expect(engine.getSnapshot().playback.currentTrack?.id).toBe("r1");
		// One radio for one seed: `move` waits on the promise `preloadNext` started, never its own.
		expect(query).toHaveBeenCalledTimes(1);
	});

	it("loads the deck on the first play of a restored session", async () => {
		const { engine, audio, resolve, stored } = harness();
		stored.playback.currentTrack = track("t1");
		stored.playback.queue = [track("t1")];
		stored.playback.positionSeconds = 42;
		await engine.start();
		expect(engine.getSnapshot().playback.status).toBe("paused");
		await vi.waitFor(() => expect(audio[0].src).toContain("t1"));
		const resolvedBefore = resolve.mock.calls.length;

		// Startup prepares the restored deck before the gesture, so Space does no network work.
		engine.toggle();
		audio[0].dispatch("loadedmetadata");
		await vi.waitFor(() => expect(engine.getSnapshot().playback.status).toBe("playing"));
		expect(audio[0].currentTime).toBe(42);
		expect(resolve.mock.calls.length).toBe(resolvedBefore);
	});

	it("resolves again rather than resuming a deck whose media id has run out", async () => {
		vi.useFakeTimers();
		const { engine, audio, resolve } = harness();
		await engine.start();
		const started = engine.play(track("t1"), [track("t1")]);
		await vi.advanceTimersByTimeAsync(0);
		await started;
		audio[0].currentTime = 120;
		audio[0].dispatch("timeupdate");
		engine.pause();
		const resolvedBefore = resolve.mock.calls.length;

		vi.setSystemTime(Date.now() + 3 * 60 * 60 * 1000);
		engine.toggle();
		await vi.advanceTimersByTimeAsync(0);
		expect(resolve.mock.calls.length).toBe(resolvedBefore + 1);
		audio[0].currentTime = 0;
		audio[0].dispatch("loadedmetadata");
		await vi.advanceTimersByTimeAsync(0);

		expect(engine.getSnapshot().playback.status).toBe("playing");
		expect(audio[0].currentTime).toBe(120);
	});

	it("resolves again rather than playing a restored deck prepared hours ago", async () => {
		vi.useFakeTimers();
		const { engine, audio, resolve, stored } = harness();
		stored.playback.currentTrack = track("t1");
		stored.playback.queue = [track("t1")];
		stored.playback.positionSeconds = 42;
		await engine.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(audio[0].src).toContain("t1");
		audio[0].dispatch("loadedmetadata");
		const resolvedBefore = resolve.mock.calls.length;

		vi.setSystemTime(Date.now() + 3 * 60 * 60 * 1000);
		engine.toggle();
		await vi.advanceTimersByTimeAsync(0);
		expect(resolve.mock.calls.length).toBe(resolvedBefore + 1);
		audio[0].currentTime = 0;
		audio[0].dispatch("loadedmetadata");
		await vi.advanceTimersByTimeAsync(0);

		expect(engine.getSnapshot().playback.status).toBe("playing");
		expect(audio[0].currentTime).toBe(42);
	});

	// The refused ids are a session store, so each test here refuses ids of its own.
	it("passes over a track upstream refuses, marks it, and says why", async () => {
		const add = vi.spyOn(toast, "add");
		const { engine } = harness({ refuse: ["gone-1"] });
		await engine.start();
		const queue = [track("gone-1"), track("t2")];
		await engine.play(queue[0], queue);

		await vi.waitFor(() => expect(engine.getSnapshot().playback.status).toBe("playing"));
		expect(engine.getSnapshot().playback.currentTrack?.id).toBe("t2");
		expect(isUnavailable(track("gone-1"))).toBe(true);
		expect(add).toHaveBeenCalledWith(expect.objectContaining({ description: "Not available in your country" }));
		add.mockRestore();
	});

	it("stays on a refused track with nothing playable after it, stating upstream's reason", async () => {
		const { engine } = harness({ refuse: ["gone-2"] });
		await engine.start();
		await engine.play(track("gone-2"), [track("gone-2")]);

		expect(engine.getSnapshot().playback).toMatchObject({
			status: "error",
			errorMessage: "Not available in your country",
		});
	});

	it("steps over a greyed-out row without asking for it, and preloads past a refused one", async () => {
		const { engine, resolve } = harness({ refuse: ["gone-3"] });
		await engine.start();
		const queue = [track("t1"), { ...track("grey"), unavailable: true as const }, track("gone-3"), track("t4")];
		await engine.play(queue[0], queue);

		await vi.waitFor(() => expect(resolve.mock.calls.map(([id]) => id)).toEqual(["t1", "gone-3", "t4"]));
		engine.next();
		await vi.waitFor(() => expect(engine.getSnapshot().playback.queueIndex).toBe(3));
	});

	it("resolves a fresh stream at the live playhead when the playing deck fails", async () => {
		const { engine, audio, resolve } = harness();
		await engine.start();
		await engine.play(track("t1"), [track("t1")]);
		audio[0].currentTime = 93;
		audio[0].dispatch("timeupdate");
		const resolvedBefore = resolve.mock.calls.length;

		// An expired media id: the element errors mid-play, and nobody has pressed anything.
		audio[0].dispatch("error");
		await vi.waitFor(() => expect(resolve.mock.calls.length).toBe(resolvedBefore + 1));
		audio[0].currentTime = 0;
		audio[0].dispatch("loadedmetadata");

		await vi.waitFor(() => expect(engine.getSnapshot().playback.status).toBe("playing"));
		expect(audio[0].currentTime).toBe(93);
	});

	it("surfaces the failure when the fresh stream fails as well", async () => {
		const { engine, audio, resolve } = harness();
		await engine.start();
		await engine.play(track("t1"), [track("t1")]);
		audio[0].dispatch("error");
		await vi.waitFor(() => expect(engine.getSnapshot().playback.status).toBe("playing"));
		const resolvedBefore = resolve.mock.calls.length;

		audio[0].dispatch("error");

		expect(engine.getSnapshot().playback.status).toBe("error");
		expect(resolve.mock.calls.length).toBe(resolvedBefore);
	});

	it("resolves again when a pause cancelled the recovery from a failed deck", async () => {
		const { engine, audio, resolve } = harness({ resolveDelay: 20 });
		await engine.start();
		await engine.play(track("t1"), [track("t1")]);
		const resolvedBefore = resolve.mock.calls.length;

		audio[0].dispatch("error");
		engine.pause();
		engine.toggle();

		await vi.waitFor(() => expect(resolve.mock.calls.length).toBe(resolvedBefore + 1));
		await vi.waitFor(() => expect(engine.getSnapshot().playback.status).toBe("playing"));
	});

	it("carries a seek made during recovery onto the fresh source", async () => {
		const { engine, audio, resolve } = harness({ resolveDelay: 20 });
		await engine.start();
		await engine.play(track("t1"), [track("t1")]);
		audio[0].currentTime = 93;
		audio[0].dispatch("timeupdate");
		const resolvedBefore = resolve.mock.calls.length;

		audio[0].dispatch("error");
		engine.seek(150);
		await vi.waitFor(() => expect(resolve.mock.calls.length).toBe(resolvedBefore + 1));
		audio[0].currentTime = 0;
		audio[0].dispatch("loadedmetadata");

		await vi.waitFor(() => expect(engine.getSnapshot().playback.status).toBe("playing"));
		expect(audio[0].currentTime).toBe(150);
	});

	it("forgets a source that failed while paused and resumes on a fresh one", async () => {
		const { engine, audio, resolve } = harness();
		await engine.start();
		await engine.play(track("t1"), [track("t1")]);
		audio[0].currentTime = 50;
		audio[0].dispatch("timeupdate");
		engine.pause();
		const resolvedBefore = resolve.mock.calls.length;

		audio[0].dispatch("error");
		expect(engine.getSnapshot().playback.status).toBe("paused");

		engine.toggle();
		await vi.waitFor(() => expect(resolve.mock.calls.length).toBe(resolvedBefore + 1));
		audio[0].currentTime = 0;
		audio[0].dispatch("loadedmetadata");
		await vi.waitFor(() => expect(engine.getSnapshot().playback.status).toBe("playing"));
		expect(audio[0].currentTime).toBe(50);
	});

	it("takes the length off the loaded media when upstream stated none", async () => {
		const { engine, audio } = harness();
		await engine.start();
		const queue = [track("t1", 0), track("t2", 0)];
		await engine.play(queue[0], queue);

		audio[0].duration = 183.4;
		audio[0].dispatch("durationchange");
		const { playback } = engine.getSnapshot();
		expect(playback.currentTrack?.durationSeconds).toBe(183);
		// The queue row is the same object, so a later resume still resolves to it by identity.
		expect(playback.queue[0]).toBe(playback.currentTrack);
	});

	it("takes the length off a deck that loaded while it was still the preloaded one", async () => {
		const { engine, audio } = harness();
		await engine.start();
		const queue = [track("t1", 0), track("t2", 0)];
		await engine.play(queue[0], queue);
		await vi.waitFor(() => expect(audio[1].src).toContain("t2"));

		// The preloaded deck learns its length while it is idle, which is the only durationchange it
		// ever fires: nothing more happens when the handoff makes it the active one.
		audio[1].duration = 183.4;
		audio[1].dispatch("durationchange");

		engine.next();
		await vi.waitFor(() => expect(engine.getSnapshot().playback.status).toBe("playing"));
		const { playback } = engine.getSnapshot();
		expect(playback.currentTrack?.id).toBe("t2");
		expect(playback.currentTrack?.durationSeconds).toBe(183);
		expect(playback.queue[1]).toBe(playback.currentTrack);
	});

	it("restarts the current track when previous is pressed past the grace window", async () => {
		const { engine, audio, resolve } = harness();
		await engine.start();
		const queue = [track("t1"), track("t2")];
		await engine.play(queue[1], queue);
		const resolvedBefore = resolve.mock.calls.length;

		audio[0].currentTime = 5;
		audio[0].dispatch("timeupdate");
		engine.previous();

		// Rewind in place: same queue row, no new resolve.
		expect(engine.getSnapshot().playback.queueIndex).toBe(1);
		expect(engine.getPosition()).toBe(0);
		expect(audio[0].currentTime).toBe(0);
		expect(resolve.mock.calls.length).toBe(resolvedBefore);

		// Inside the grace window it still steps back a track.
		audio[0].currentTime = 1;
		audio[0].dispatch("timeupdate");
		engine.previous();
		await vi.waitFor(() => expect(engine.getSnapshot().playback.queueIndex).toBe(0));
	});

	it("ignores the trailing timeupdate a paused deck fires while the next track loads", async () => {
		const { engine, audio } = harness({ resolveDelay: 5 });
		await engine.start();
		const queue = [track("t1"), track("t2")];
		await engine.play(queue[0], queue);

		audio[0].currentTime = 120;
		audio[0].dispatch("timeupdate");
		expect(engine.getPosition()).toBe(120);

		// Same deck, still holding t1 at 120s: its pause must not put that back on the clock.
		const playing = engine.play(queue[1], queue);
		audio[0].dispatch("timeupdate");
		expect(engine.getPosition()).toBe(0);
		await playing;
		expect(engine.getPosition()).toBe(0);
	});

	it("resolves the clicked row when a queue holds duplicate tracks", async () => {
		const { engine } = harness();
		await engine.start();
		const first = track("dup");
		const second = track("dup");
		const queue = [first, second];
		await engine.play(second, queue);

		expect(engine.getSnapshot().playback.queueIndex).toBe(1);
	});

	it("queues a copy after the current track, so the row it came from stays addressable", async () => {
		const { engine, saved } = harness();
		await engine.start();
		const queue = [track("t1"), track("t2")];
		await engine.play(queue[0], queue);
		const before = saved.length;

		engine.enqueue(queue.slice(1), "next");
		const { playback } = engine.getSnapshot();

		expect(playback.queue.map((item) => item.id)).toEqual(["t1", "t2", "t2"]);
		// The same object twice over would make `play`'s identity lookup resolve the second row to the first.
		expect(playback.queue[1]).not.toBe(playback.queue[2]);
		expect(playback.queueIndex).toBe(0);
		await vi.waitFor(() => expect(saved.length).toBeGreaterThan(before));
	});

	it("swaps the queue under the playing track without restarting it", async () => {
		const { engine, audio } = harness();
		await engine.start();
		const first = track("t1");
		await engine.play(first, [first]);
		audio[0].currentTime = 90;
		audio[0].dispatch("timeupdate");
		const played = audio[0].played;

		// What starting a radio off the current song hands back: the same song, then its queue.
		engine.setQueue([first, track("t2"), track("t3")], { type: "radio", title: "Radio" });
		const { playback } = engine.getSnapshot();

		expect(playback.queue.map((item) => item.id)).toEqual(["t1", "t2", "t3"]);
		expect(playback.queueIndex).toBe(0);
		expect(playback.context?.title).toBe("Radio");
		expect(playback.status).toBe("playing");
		// The deck was neither reloaded nor started again, so the song plays on from where it was.
		expect(audio[0].played).toBe(played);
		expect(engine.getPosition()).toBe(90);
	});

	it("plays straight away when something is queued with nothing playing", async () => {
		const { engine } = harness();
		await engine.start();

		engine.enqueue([track("t1")], "end");

		await vi.waitFor(() => expect(engine.getSnapshot().playback.status).toBe("playing"));
		expect(engine.getSnapshot().playback.currentTrack?.id).toBe("t1");
	});

	it("keeps pointing at the same track when an earlier row is removed", async () => {
		const { engine } = harness();
		await engine.start();
		const queue = [track("t1"), track("t2"), track("t3")];
		await engine.play(queue[1], queue);

		engine.dequeue(0);
		const { playback } = engine.getSnapshot();

		expect(playback.queueIndex).toBe(0);
		expect(playback.currentTrack?.id).toBe("t2");
		expect(playback.queue.map((item) => item.id)).toEqual(["t2", "t3"]);
	});

	it("swaps the current track without starting playback when the queue is paused", async () => {
		const { engine, audio } = harness();
		await engine.start();
		const queue = [track("t1"), track("t2")];
		await engine.play(queue[0], queue);
		engine.pause();
		const played = audio[0].played + audio[1].played;

		engine.dequeue(0);
		const { playback } = engine.getSnapshot();

		expect(playback.currentTrack?.id).toBe("t2");
		expect(playback.status).toBe("paused");
		expect(audio[0].played + audio[1].played).toBe(played);
		// The deck no longer holds the current track, so it must not look loaded: `play` would resume it.
		expect(audio[0].src).toBe("");
	});

	it("goes idle when the last row is removed", async () => {
		const { engine } = harness();
		await engine.start();
		const only = track("t1");
		await engine.play(only, [only]);

		engine.dequeue(0);
		const { playback } = engine.getSnapshot();

		expect(playback).toMatchObject({ status: "idle", queueIndex: -1, queue: [] });
		expect(playback.currentTrack).toBeUndefined();
	});

	/** Plays the first row with the second already prepared on the idle deck. */
	async function playing(ids: string[], options: Parameters<typeof harness>[0] = {}) {
		const h = harness(options);
		await h.engine.start();
		const queue = ids.map((id) => track(id));
		await h.engine.play(queue[0], queue);
		if (!options.resolveDelay) await settle();
		return { ...h, queue };
	}
	const settle = () => new Promise((done) => setTimeout(done, 0));
	const resolved = (h: Harness) => h.resolve.mock.calls.map(([id]) => id);

	it("gives the prepared track the new normalization without loading it again", async () => {
		const h = await playing(["t1", "t2"]);
		h.stored.settings.normalization = "quiet";
		h.engine.settingsChanged(h.stored.settings);
		expect(h.gains[1]?.value).toBeCloseTo(10 ** (-6 / 20), 5);

		h.engine.next();
		// Already on the tick the deck starts, so not one sample of it plays at the old level.
		expect(h.gains[2]?.value).toBeCloseTo(10 ** (-11 / 20), 5);
		expect(h.audio[1].played).toBe(1);
		await vi.waitFor(() => expect(h.engine.getSnapshot().playback.status).toBe("playing"));
		expect(h.engine.getSnapshot().gainDb).toBeCloseTo(-11, 5);
		expect(h.audio[1].loaded).toBe(1);
		expect(resolved(h)).toEqual(["t1", "t2"]);
	});

	it("normalizes a preload that lands after the setting changed to the new level", async () => {
		const h = await playing(["t1", "t2"], { resolveDelay: 20 });
		h.stored.settings.normalization = "quiet";
		h.engine.settingsChanged(h.stored.settings);
		await vi.waitFor(() => expect(h.audio[1].src).toContain("t2"));
		await settle();
		h.engine.next();
		expect(h.gains[2]?.value).toBeCloseTo(10 ** (-11 / 20), 5);
	});

	it("prepares the next track again when the quality changes, and can still hand off meanwhile", async () => {
		const h = await playing(["t1", "t2", "t3"]);
		h.stored.settings.quality = "low";
		h.engine.settingsChanged(h.stored.settings);
		expect(h.resolve.mock.lastCall).toEqual(["t2", "low"]);
		h.engine.next();
		expect(h.audio[1].played).toBe(1);
		await settle();
		// The late answer did not reload the deck that is playing by now.
		expect(h.audio[1].loaded).toBe(1);
		expect(h.engine.getSnapshot().playback.currentTrack?.id).toBe("t2");
	});

	it("prepares a track queued to play next in place of the one that was", async () => {
		const h = await playing(["t1", "t2"]);
		h.engine.enqueue([track("t9")], "next");
		await settle();
		expect(h.audio[1].src).toContain("t9");
		h.engine.next();
		expect(h.audio[1].played).toBe(1);
		expect(h.engine.getSnapshot().playback.currentTrack?.id).toBe("t9");
	});

	it("keeps the prepared track when an edit does not change what follows", async () => {
		const h = await playing(["t1", "t2", "t3"]);
		h.engine.enqueue([track("t9")], "end");
		h.engine.dequeue(2);
		await settle();
		expect(resolved(h)).toEqual(["t1", "t2"]);
		h.engine.next();
		expect(h.audio[1].played).toBe(1);
	});

	it("still hands off to the prepared track when an earlier row is removed", async () => {
		const h = harness();
		await h.engine.start();
		const queue = ["t0", "t1", "t2"].map((id) => track(id));
		await h.engine.play(queue[1], queue);
		await settle();
		h.engine.dequeue(0);
		h.engine.next();
		expect(h.audio[1].played).toBe(1);
		expect(h.engine.getSnapshot().playback).toMatchObject({ queueIndex: 1, currentTrack: { id: "t2" } });
		expect(resolved(h)).toEqual(["t1", "t2"]);
	});

	it("prepares the row after the one that was removed", async () => {
		const h = await playing(["t1", "t2", "t3"]);
		h.engine.dequeue(1);
		await settle();
		expect(h.audio[1].src).toContain("t3");
	});

	it("drops a preload still resolving when the queue changes under it", async () => {
		const h = await playing(["t1", "t2"], { resolveDelay: 20 });
		h.resolve.mockImplementationOnce(async () => ({
			url: "nixie://app/media/t9",
			fingerprint: { itag: 251, mimeType: "audio/webm", codec: "opus", bitrate: 128000, durationMs: 200000 },
			integratedLufs: -8,
		}));
		h.engine.enqueue([track("t9")], "next");
		await new Promise((done) => setTimeout(done, 40));
		// t2 answered last, and must not have taken the deck from t9.
		expect(h.audio[1].src).toContain("t9");
	});

	it("replays the track when repeat one is chosen after the next one was prepared", async () => {
		const h = await playing(["t1", "t2"]);
		h.engine.cycleRepeat();
		h.engine.cycleRepeat();
		await settle();
		expect(h.audio[1].src).toContain("t1");
		h.audio[0].dispatch("ended");
		expect(h.engine.getSnapshot().playback.currentTrack?.id).toBe("t1");
	});

	it("goes back to the row below when shuffle is turned off", async () => {
		const h = harness({ random: () => 0.9 });
		h.stored.playback.shuffle = true;
		await h.engine.start();
		const queue = ["t1", "t2", "t3"].map((id) => track(id));
		await h.engine.play(queue[1], queue);
		await settle();
		expect(h.audio[1].src).toContain("t1");
		h.engine.toggleShuffle();
		await settle();
		expect(h.audio[1].src).toContain("t3");
		h.engine.next();
		expect(h.engine.getSnapshot().playback.currentTrack?.id).toBe("t3");
	});

	it("prepares the next track after a pause and resume cancelled its preload", async () => {
		const h = await playing(["t1", "t2"], { resolveDelay: 20 });
		h.engine.pause();
		await h.engine.play();
		await vi.waitFor(() => expect(h.audio[1].src).toContain("t2"));
	});

	it("tries a preload that failed again, not on every tick", async () => {
		vi.useFakeTimers();
		const h = harness();
		await h.engine.start();
		const queue = [track("t1"), track("t2")];
		const answer = h.resolve.getMockImplementation() as (id: string) => Promise<unknown>;
		h.resolve.mockImplementation(async (id: string) => {
			if (id === "t2") throw new Error("offline");
			return answer(id);
		});
		await h.engine.play(queue[0], queue);
		await vi.advanceTimersByTimeAsync(0);
		h.audio[0].dispatch("timeupdate");
		// A minute of ticks: a second after the first failure, then two, four, eight, sixteen.
		for (let tick = 0; tick < 240; tick++) {
			await vi.advanceTimersByTimeAsync(250);
			h.audio[0].dispatch("timeupdate");
		}
		expect(resolved(h).filter((id) => id === "t2")).toHaveLength(6);

		h.resolve.mockImplementation(answer);
		await vi.advanceTimersByTimeAsync(32_000);
		h.audio[0].dispatch("timeupdate");
		await vi.advanceTimersByTimeAsync(0);
		expect(h.audio[1].src).toContain("t2");
		h.engine.dispose();
	});

	it("prepares the next track again when its deck fails while it waits", async () => {
		vi.useFakeTimers();
		const h = harness();
		await h.engine.start();
		const queue = [track("t1"), track("t2")];
		await h.engine.play(queue[0], queue);
		await vi.advanceTimersByTimeAsync(0);
		h.audio[1].dispatch("error");
		await vi.advanceTimersByTimeAsync(1000);
		h.audio[0].dispatch("timeupdate");
		await vi.advanceTimersByTimeAsync(0);
		expect(h.audio[1].loaded).toBe(2);
		h.engine.dispose();
	});

	it("starts a context again that lost its output under a playing deck", async () => {
		const resume = vi.fn(async () => {});
		const h = await playing(["t1"], { context: { resume } });
		resume.mockClear();
		const context = h.audioContext()!;
		resume.mockImplementation(async () => {
			context.state = "running";
		});
		context.state = "suspended";
		context.dispatchEvent(new Event("statechange"));
		await settle();
		expect(resume).toHaveBeenCalledTimes(1);
		expect(h.engine.getSnapshot().playback.status).toBe("playing");
	});

	it("pauses when the context will not start again, rather than saying it plays", async () => {
		vi.useFakeTimers();
		const resume = vi.fn(async () => {});
		const h = harness({ context: { resume } });
		await h.engine.start();
		await h.engine.play(track("t1"), [track("t1")]);
		const context = h.audioContext()!;
		context.state = "suspended";
		context.dispatchEvent(new Event("statechange"));
		await vi.advanceTimersByTimeAsync(10_000);
		expect(h.engine.getSnapshot().playback.status).toBe("paused");
		h.engine.dispose();
	});

	it("does not ask a context that stops as soon as it starts again without a pause", async () => {
		vi.useFakeTimers();
		let context: (EventTarget & { state: string }) | undefined;
		const resume = vi.fn(async () => {
			if (context?.state !== "suspended") return;
			for (const state of ["running", "suspended"]) {
				context.state = state;
				context.dispatchEvent(new Event("statechange"));
			}
		});
		const h = harness({ context: { resume } });
		await h.engine.start();
		await h.engine.play(track("t1"), [track("t1")]);
		context = h.audioContext()!;
		resume.mockClear();
		context.state = "suspended";
		context.dispatchEvent(new Event("statechange"));
		await vi.advanceTimersByTimeAsync(10_000);
		expect(resume).toHaveBeenCalledTimes(5);
		expect(h.engine.getSnapshot().playback.status).toBe("paused");
		h.engine.dispose();
	});

	it("leaves a context that stops while nothing plays alone", async () => {
		const resume = vi.fn(async () => {});
		const h = await playing(["t1"], { context: { resume } });
		h.engine.pause();
		resume.mockClear();
		h.audioContext()!.state = "suspended";
		h.audioContext()!.dispatchEvent(new Event("statechange"));
		await settle();
		expect(resume).not.toHaveBeenCalled();
	});

	it("keeps the new quality for the next track through a pause and resume", async () => {
		const h = await playing(["t1", "t2"]);
		const answer = h.resolve.getMockImplementation() as (id: string) => Promise<unknown>;
		h.resolve.mockImplementation(async (id: string) => {
			await new Promise((done) => setTimeout(done, 20));
			return answer(id);
		});
		h.stored.settings.quality = "low";
		h.engine.settingsChanged(h.stored.settings);
		h.engine.pause();
		await h.engine.play();
		await vi.waitFor(() => expect(h.audio[1].loaded).toBe(2));
		// One resolve for the change, not another for the resume.
		expect(h.resolve.mock.calls.filter(([id]) => id === "t2").map(([, quality]) => quality)).toEqual(["high", "low"]);
	});

	it("leaves the prepared track alone when the quality changes just before it starts", async () => {
		const h = await playing(["t1", "t2"]);
		h.audio[0].duration = 200;
		h.audio[0].currentTime = 197;
		h.stored.settings.quality = "low";
		h.engine.settingsChanged(h.stored.settings);
		expect(resolved(h)).toEqual(["t1", "t2"]);
	});

	it("resolves a restored track again when the quality changed while it resolved", async () => {
		const h = harness({ resolveDelay: 10 });
		const current = track("t1");
		Object.assign(h.stored.playback, { currentTrack: current, queue: [current], queueIndex: 0, positionSeconds: 7 });
		await h.engine.start();
		h.stored.settings.quality = "low";
		h.engine.settingsChanged(h.stored.settings);
		await new Promise((done) => setTimeout(done, 20));
		await h.engine.play();
		expect(h.resolve.mock.calls).toEqual([
			["t1", "high"],
			["t1", "low"],
		]);
	});

	it("asks for the next track once however often it is paused while that resolves", async () => {
		const h = await playing(["t1", "t2"], { resolveDelay: 20 });
		for (let press = 0; press < 8; press++) h.engine.toggle();
		await vi.waitFor(() => expect(h.audio[1].src).toContain("t2"));
		expect(resolved(h)).toEqual(["t1", "t2"]);
	});

	it("keeps the prepared replay of a lone row that repeats under shuffle", async () => {
		const h = harness();
		Object.assign(h.stored.playback, { shuffle: true, repeat: "all" });
		await h.engine.start();
		const only = track("t1");
		await h.engine.play(only, [only]);
		await settle();
		h.engine.pause();
		await h.engine.play();
		await settle();
		expect(resolved(h)).toEqual(["t1", "t1"]);
	});

	it("keeps the prepared replay when shuffle is turned on under repeat one", async () => {
		const h = harness();
		h.stored.playback.repeat = "one";
		await h.engine.start();
		const queue = [track("t1"), track("t2")];
		await h.engine.play(queue[0], queue);
		await settle();
		h.engine.toggleShuffle();
		await settle();
		expect(resolved(h)).toEqual(["t1", "t1"]);
	});

	it("starts a context again that lost its output while the track was starting", async () => {
		const h = await playing(["t1", "t2"]);
		const context = h.audioContext()! as EventTarget & { state: string; resume: () => Promise<void> };
		let ready = () => {};
		h.audio[0].play = () => new Promise((done) => (ready = done));
		const resume = vi.fn(async () => {});
		context.resume = resume;
		const started = h.engine.play(h.queue[0], h.queue);
		await settle();
		context.state = "suspended";
		context.dispatchEvent(new Event("statechange"));
		resume.mockClear();
		ready();
		await started;
		expect(h.engine.getSnapshot().playback.status).toBe("playing");
		expect(resume).toHaveBeenCalledTimes(1);
		h.engine.dispose();
	});

	it("still extends the queue when playback was paused and resumed while the radio loaded", async () => {
		const h = await playing(["t1"], { radio: [track("r1")], radioDelay: 20 });
		h.engine.pause();
		await h.engine.play();
		await vi.waitFor(() => expect(h.audio[1].src).toContain("r1"));
		expect(h.query).toHaveBeenCalledTimes(1);
	});

	it("does not add a radio to a queue that replaced the one it was asked for", async () => {
		const h = await playing(["t1"], { radio: [track("r1")], radioDelay: 20 });
		h.engine.setQueue([h.queue[0]!, track("t2")]);
		await new Promise((done) => setTimeout(done, 40));
		expect(h.engine.getSnapshot().playback.queue.map((item) => item.id)).toEqual(["t1", "t2"]);
	});

	it("does not ask for radio after radio when every row it gets is refused", async () => {
		let row = 0;
		const h = harness();
		h.query.mockImplementation(async () => ({ items: [{ ...track(`r${row++}`), unavailable: true }] }));
		await h.engine.start();
		await h.engine.play(track("t1"), [track("t1")]);
		await new Promise((done) => setTimeout(done, 20));
		expect(h.query).toHaveBeenCalledTimes(1);
	});

	it("plays on from a seek back made after the track ran out", async () => {
		const h = await playing(["t1", "t2"], { resolveDelay: 20 });
		h.audio[0].paused = true;
		h.audio[0].dispatch("ended");
		h.engine.seek(5);
		expect(h.audio[0].paused).toBe(false);
		await vi.waitFor(() => expect(h.audio[1].src).toContain("t2"));
		await settle();
		expect(h.engine.getSnapshot().playback.currentTrack?.id).toBe("t1");
	});

	it("moves on when a track that ran out is paused and resumed before the next one is ready", async () => {
		const h = await playing(["t1", "t2"], { resolveDelay: 20 });
		h.audio[0].paused = true;
		h.audio[0].dispatch("ended");
		h.engine.pause();
		await h.engine.play();
		expect(h.engine.getSnapshot().playback.currentTrack?.id).toBe("t2");
	});

	it("reports a start that a pause interrupted once it is resumed, and only then", async () => {
		const h = await playing(["t1", "t2"]);
		h.command.mockClear();
		h.engine.next();
		h.engine.pause();
		await settle();
		expect(h.command.mock.calls.map(([command]) => command)).not.toContainEqual(
			expect.objectContaining({ trackId: "t2" })
		);
		await h.engine.play();
		expect(h.command).toHaveBeenLastCalledWith({ type: "history", trackId: "t2", positionSeconds: 0 });
	});

	it("reports one start for a track recovered from a failed deck", async () => {
		const h = await playing(["t1", "t2"]);
		h.command.mockClear();
		h.audio[0].currentTime = 30;
		h.audio[0].dispatch("timeupdate");
		h.audio[0].dispatch("error");
		await settle();
		expect(h.engine.getSnapshot().playback.status).toBe("playing");
		expect(h.command).not.toHaveBeenCalled();
	});

	it("starts at the new level a track that was still loading when the level changed", async () => {
		const h = await playing(["t1", "t2"]);
		let ready = () => {};
		h.audio[0].play = () => new Promise((done) => (ready = done));
		const started = h.engine.play(h.queue[0], h.queue);
		await settle();
		h.stored.settings.normalization = "quiet";
		h.engine.settingsChanged(h.stored.settings);
		ready();
		await started;
		expect(h.gains[1]?.value).toBeCloseTo(10 ** (-11 / 20), 5);
		expect(h.engine.getSnapshot().gainDb).toBeCloseTo(-11, 5);
	});

	it("keeps the level of a track that is only resumed", async () => {
		const h = await playing(["t1", "t2"]);
		h.engine.pause();
		const resumed = h.engine.play();
		h.stored.settings.normalization = "quiet";
		h.engine.settingsChanged(h.stored.settings);
		await resumed;
		expect(h.gains[1]?.value).toBeCloseTo(10 ** (-6 / 20), 5);
	});
});

describe("another device's queue", () => {
	const left = (patch: Partial<DeviceQueue> = {}): DeviceQueue => ({
		label: "From your iPhone",
		queue: [track("p1"), track("p2"), track("p3")],
		queueIndex: 1,
		positionSeconds: 29,
		startedAt: Date.now() - 60_000,
		...patch,
	});
	/** A restored session of this device, paused on `t2` at 42 seconds. */
	async function restored() {
		const made = harness();
		const queue = [track("t1"), track("t2")];
		Object.assign(made.stored.playback, { queue, queueIndex: 1, currentTrack: queue[1], positionSeconds: 42 });
		await made.engine.start();
		await vi.waitFor(() => expect(made.audio[0].src).toContain("t2"));
		made.position.mockClear();
		return made;
	}

	it("stands in the player paused, with this device's queue still the stored one", async () => {
		const { engine, audio, position, saved } = await restored();
		engine.offer(left());
		expect(engine.getSnapshot()).toMatchObject({
			offer: "From your iPhone",
			playback: { status: "paused", queueIndex: 1, currentTrack: { id: "p2" } },
		});
		expect(engine.getPosition()).toBe(29);
		await vi.waitFor(() => expect(audio[0].src).toContain("p2"));
		// Main stores whatever position it is told, and the stored track is still this device's.
		expect(position).not.toHaveBeenCalled();

		engine.setVolume(0.3);
		await vi.waitFor(() => expect(saved).toHaveLength(1));
		expect(saved[0]?.playback).toMatchObject({ currentTrack: { id: "t2" }, positionSeconds: 42, volume: 0.3 });
	});

	it("goes on from where the other device was, and becomes this device's own", async () => {
		const { engine, audio, saved, command } = await restored();
		engine.offer(left());
		await vi.waitFor(() => expect(audio[0].src).toContain("p2"));
		audio[0].dispatch("loadedmetadata");
		engine.toggle();
		await vi.waitFor(() => expect(engine.getSnapshot().playback.status).toBe("playing"));
		expect(audio[0].currentTime).toBe(29);
		expect(engine.getSnapshot().offer).toBeUndefined();
		expect(command).toHaveBeenCalledWith({ type: "history", trackId: "p2", positionSeconds: 0 });
		await vi.waitFor(() => expect(saved.at(-1)?.playback.currentTrack?.id).toBe("p2"));
		// What is playing here is newer than what was just taken over.
		engine.pause();
		engine.offer(left({ positionSeconds: 90 }));
		expect(engine.getSnapshot().offer).toBeUndefined();
	});

	it("gives this device's queue back where it was, and is not made twice", async () => {
		const { engine, audio, saved } = await restored();
		const offer = left();
		engine.offer(offer);
		engine.dismissOffer();
		expect(engine.getSnapshot()).toMatchObject({
			offer: undefined,
			playback: { status: "paused", queueIndex: 1, currentTrack: { id: "t2" } },
		});
		expect(engine.getPosition()).toBe(42);
		await vi.waitFor(() => expect(audio[0].src).toContain("t2"));
		await vi.waitFor(() => expect(saved.at(-1)?.playback.settledAt).toBeGreaterThan(offer.startedAt));
		expect(saved.at(-1)?.playback).toMatchObject({ currentTrack: { id: "t2" }, positionSeconds: 42 });

		engine.offer(offer);
		expect(engine.getSnapshot().offer).toBeUndefined();
		// A track that starts there afterwards is news again.
		engine.offer(left({ startedAt: Date.now() + 1000 }));
		expect(engine.getSnapshot().offer).toBe("From your iPhone");
	});

	it("is refused while something plays here, and when this device played later", async () => {
		const { engine } = await restored();
		await engine.play(track("t9"), [track("t9")]);
		engine.offer(left({ startedAt: Date.now() + 1000 }));
		expect(engine.getSnapshot().playback.currentTrack?.id).toBe("t9");

		const later = harness();
		later.stored.playback.settledAt = Date.now();
		await later.engine.start();
		later.engine.offer(left());
		expect(later.engine.getSnapshot().offer).toBeUndefined();
	});

	it("follows the other device to a later position and a later track", async () => {
		const { engine, resolve } = await restored();
		const offer = left();
		engine.offer(offer);
		const asked = resolve.mock.calls.length;
		engine.offer({ ...offer, positionSeconds: 145 });
		expect(engine.getPosition()).toBe(145);
		expect(resolve.mock.calls.length).toBe(asked);

		engine.offer(left({ queueIndex: 2, positionSeconds: 0, startedAt: offer.startedAt + 1000 }));
		expect(engine.getSnapshot().playback.currentTrack?.id).toBe("p3");
		engine.dismissOffer();
		expect(engine.getSnapshot().playback.currentTrack?.id).toBe("t2");
	});

	it("keeps the position the listener chose in it", async () => {
		const { engine } = await restored();
		const offer = left();
		engine.offer(offer);
		engine.seek(5);
		engine.offer({ ...offer, positionSeconds: 145 });
		engine.offer({ ...offer, positionSeconds: 155 });
		expect(engine.getPosition()).toBe(5);
	});

	it("is taken over by an edit of its queue", async () => {
		const { engine, saved } = await restored();
		engine.offer(left());
		engine.enqueue([track("x1")], "end");
		expect(engine.getSnapshot().offer).toBeUndefined();
		await vi.waitFor(() =>
			expect(saved.at(-1)?.playback.queue.map((item) => item.id)).toEqual(["p1", "p2", "p3", "x1"])
		);
	});

	it("leaves a first start with nothing to go back to idle again", async () => {
		const { engine } = harness();
		await engine.start();
		engine.offer(left());
		expect(engine.getSnapshot().playback.status).toBe("paused");
		engine.dismissOffer();
		expect(engine.getSnapshot().playback).toMatchObject({ status: "idle", queue: [] });
		expect(engine.getSnapshot().playback.currentTrack).toBeUndefined();
	});
});
