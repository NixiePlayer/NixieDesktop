import type { AudioEngine } from "#/lib/audio-engine";

const ASK_INTERVAL_MS = 60_000;
/** How long a window left in front goes on asking. One abandoned for the afternoon must not. */
const WATCH_MS = 10 * 60_000;

/** Kept across mounts, so that drawing the shell again is not a reason to ask again. */
let askedAt = Number.NEGATIVE_INFINITY;

/**
 * Asks what was left playing on another device and offers it in the player: at once, on each return to
 * the window, and every minute it then stays in front, so that a song started on a phone beside the
 * computer shows up too. Never more than once a minute, and never while something plays here, where the
 * answer would have no use. Silent when it fails, since nobody pressed anything.
 */
export function watchDeviceQueue(engine: AudioEngine) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let until = 0;
	let offered = false;
	let stopped = false;

	async function ask() {
		askedAt = Date.now();
		const queue = await window.nixie?.music.deviceQueue().catch(() => undefined);
		if (!queue || stopped) return;
		engine.offer(queue);
		offered = Boolean(engine.getSnapshot().offer);
	}

	function check() {
		clearTimeout(timer);
		const { playback, offer } = engine.getSnapshot();
		const now = Date.now();
		if (playback.status !== "paused" && playback.status !== "idle") {
			until = now + WATCH_MS;
			offered = false;
		} else if (offered && !offer) {
			// Dismissed. The next song over there would otherwise take the player again under their eyes.
			return;
		} else if (now >= askedAt + ASK_INTERVAL_MS) {
			void ask();
		}
		// The second is for a player that is busy past the minute: it is looked at again, and nothing is asked.
		const next = Math.max(askedAt + ASK_INTERVAL_MS, now + 1000);
		if (document.hasFocus() && next < until) timer = setTimeout(check, next - now);
	}

	function enter() {
		until = Date.now() + WATCH_MS;
		offered = Boolean(engine.getSnapshot().offer);
		check();
	}

	const leave = () => clearTimeout(timer);

	// An offer stands in for the restored session, so that has to be there first.
	void engine.start().then(() => {
		if (stopped) return;
		window.addEventListener("focus", enter);
		window.addEventListener("blur", leave);
		enter();
	});

	return () => {
		stopped = true;
		leave();
		window.removeEventListener("focus", enter);
		window.removeEventListener("blur", leave);
	};
}
