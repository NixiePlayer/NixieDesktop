import { createContext, useContext, useEffect, useSyncExternalStore, type ReactNode } from "react";
import { createAudioEngine, type AudioEngine, type EngineState } from "#/lib/audio-engine";
import { coverImage, heldCover } from "#/lib/cover-image";
import { artistNames } from "#/shared/entities";

export type PlayerContextValue = AudioEngine;

// A module-level singleton, because `createMediaElementSource` may be called only once per
// element for the lifetime of the process and StrictMode mounts effects twice.
let singleton: AudioEngine | undefined;
const getEngine = () => (singleton ??= createAudioEngine());

const PlayerContext = createContext<AudioEngine | undefined>(undefined);

export function PlayerProvider({ children }: { children: ReactNode }) {
	const engine = getEngine();

	useEffect(() => {
		void engine.start();
	}, [engine]);

	useEffect(() => {
		if (!window.nixie) return;
		return window.nixie.player.onMediaCommand((command) => {
			void engine.start().then(() => {
				if (command.type === "play") void engine.play();
				if (command.type === "pause") engine.pause();
				if (command.type === "toggle") engine.toggle();
				if (command.type === "next") engine.next();
				if (command.type === "previous") engine.previous();
				if (command.type === "seek" && command.positionSeconds !== undefined) engine.seek(command.positionSeconds);
			});
		});
	}, [engine]);

	useEffect(() => {
		if (!("mediaSession" in navigator)) return;
		navigator.mediaSession.setActionHandler("play", () => void engine.play());
		navigator.mediaSession.setActionHandler("pause", () => engine.pause());
		// These two are the hardware keys and the Now Playing widget, the only transport controls
		// reachable without the app on screen, so they announce the track they land on exactly as an
		// automatic advance does. Main still draws nothing while the window has focus, which is what
		// keeps a key pressed over the open app silent.
		navigator.mediaSession.setActionHandler("nexttrack", () => engine.next(true));
		navigator.mediaSession.setActionHandler("previoustrack", () => engine.previous(true));
	}, [engine]);

	return (
		<PlayerContext.Provider value={engine}>
			<SystemIntegration />
			{children}
		</PlayerContext.Provider>
	);
}

/** Stable engine reference. Consuming it alone never causes a re-render. */
export function usePlayer(): AudioEngine {
	const engine = useContext(PlayerContext);
	if (!engine) throw new Error("usePlayer must be used inside PlayerProvider");
	return engine;
}

export function usePlayback(): EngineState {
	const engine = usePlayer();
	return useSyncExternalStore(engine.subscribe, engine.getSnapshot);
}

/**
 * Position updates land about four times a second, so they get their own channel and only
 * the seek row, the clock, and the lyrics highlight subscribe to them.
 */
export function usePlaybackPosition(): number {
	const engine = usePlayer();
	return useSyncExternalStore(engine.subscribePosition, engine.getPosition);
}

/** How long a new track's Now Playing entry waits for its cover before it goes out without it. */
const COVER_WAIT_MS = 250;

/**
 * Keeps the macOS Now Playing widget in step with the app. Mounted with the player and not with the shell,
 * since playback and its media keys go on under the account chooser.
 */
function SystemIntegration() {
	const { playback } = usePlayback();
	const track = playback.currentTrack;
	// Chromium builds the Now Playing entry when a deck actually starts playing, and a write that
	// landed before that moment is not what it reads: the widget then names the application instead
	// of the song. `currentTrack` is set while the track is still resolving, and a resume or a
	// restored session never changes it at all, so the write is replayed once playback is live.
	const playing = playback.status === "playing";

	// Read ahead, so an advance writes the title and the cover together.
	const nextCover = playback.queue[playback.queueIndex + 1]?.artworkUrl;

	useEffect(() => {
		if (!playing || !nextCover || heldCover(nextCover)) return;
		const gone = new AbortController();
		void coverImage(nextCover, gone.signal);
		return () => gone.abort();
	}, [playing, nextCover]);

	useEffect(() => {
		if (!("mediaSession" in navigator) || !track) return;
		const write = (artwork: MediaImage[]) => {
			navigator.mediaSession.metadata = new MediaMetadata({
				title: track.title,
				artist: artistNames(track.artists),
				album: track.album?.title,
				artwork,
			});
		};
		const cached = heldCover(track.artworkUrl);
		if (cached) return write([cached]);
		// Written once with its cover when that lands quickly. A slow one is stood in for by the app's own
		// mark: a write without a cover leaves the previous song's in the macOS entry.
		const gone = new AbortController();
		let landed = false;
		const standIn = setTimeout(
			() =>
				void coverImage(undefined, gone.signal).then((mark) => {
					if (!landed && !gone.signal.aborted) write(mark ? [mark] : []);
				}),
			COVER_WAIT_MS
		);
		void coverImage(track.artworkUrl, gone.signal).then((image) => {
			if (gone.signal.aborted) return;
			landed = true;
			clearTimeout(standIn);
			write(image ? [image] : []);
		});
		return () => {
			clearTimeout(standIn);
			gone.abort();
		};
	}, [track, playing]);

	return null;
}
