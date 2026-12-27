import logo from "#/assets/logo.png";

/** Waits between the attempts at one cover. A failed request says nothing about the next one. */
const RETRY_MS = [1_000, 5_000];

/**
 * Chromium downloads Now Playing artwork itself rather than reusing the page's copy, and it does not
 * resolve the `nixie:` scheme, so the cover goes over as a data URL. The size is measured rather than
 * claimed: an entry stating none scores as sizeless and can lose the selection to nothing at all.
 */
async function artworkImage(url: string, signal: AbortSignal): Promise<MediaImage> {
	const response = await fetch(url, { signal });
	if (!response.ok) throw new Error(`Cover answered ${response.status}`);
	const blob = await response.blob();
	const bitmap = await createImageBitmap(blob);
	const sizes = `${bitmap.width}x${bitmap.height}`;
	bitmap.close();
	const src = await new Promise<string>((resolve, reject) => {
		const reader = new FileReader();
		reader.addEventListener("load", () => resolve(reader.result as string), { once: true });
		reader.addEventListener("error", () => reject(reader.error), { once: true });
		reader.readAsDataURL(blob);
	});
	return { src, sizes, type: blob.type };
}

/**
 * The covers read last: the playing track's, so replaying the metadata on a status change costs no round
 * trip, and the next one's, so its title never appears without it.
 */
const held = new Map<string, MediaImage>();
const HOLD_LIMIT = 4;

export const heldCover = (url: string | undefined) => (url ? held.get(url) : undefined);

function hold(url: string, image: MediaImage) {
	held.delete(url);
	held.set(url, image);
	const oldest = held.keys().next().value;
	if (held.size > HOLD_LIMIT && oldest) held.delete(oldest);
}

/**
 * The cover to show for a track, or the app's own mark when it has none that loads. Never nothing: the
 * macOS entry has no way to drop a cover, only to replace it, so the previous song's would stay.
 */
export async function coverImage(
	url: string | undefined,
	signal: AbortSignal,
	read: (url: string, signal: AbortSignal) => Promise<MediaImage> = artworkImage
): Promise<MediaImage | undefined> {
	for (const wait of url ? [...RETRY_MS, 0] : []) {
		try {
			const image = await read(url as string, signal);
			hold(url as string, image);
			return image;
		} catch {
			if (signal.aborted) return;
			if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
			if (signal.aborted) return;
		}
	}
	return read(logo, signal).catch(() => undefined);
}
