import { randomBytes } from "node:crypto";
import { net } from "electron";
import { MEDIA_ID_LIFETIME_MS, type AudioVariantFingerprint } from "../src/shared/contracts";
import { diagnosticReason } from "../src/shared/diagnostics";
import { parseByteRange, type ByteRange } from "../src/shared/range";

interface MediaTarget {
	url?: string;
	contentLength?: number;
	fingerprint: AudioVariantFingerprint;
	expiresAt: number;
}

/**
 * Image CDNs YouTube hands out thumbnails from. Anything else is not artwork, it is a proxy request.
 * `gstatic` is the one that is not a CDN of uploads: liked music and saved episodes are the two
 * playlists nobody made, and their covers are static art YouTube Music ships with itself
 * (`/youtube/media/ytm/images/pbg/…-@576.png`). Leaving it out 404s the only cover those two carry.
 */
const ARTWORK_HOSTS = [".googleusercontent.com", ".ggpht.com", ".ytimg.com", ".gstatic.com"];

/**
 * A mix nobody made ("Discover Mix", "New Release Mix", the rest of them) is pictured with a collage
 * YouTube Music renders on demand from its own origin, `music.youtube.com/image/mixart?r=…`, and not
 * from any CDN of uploads. Left out, every mix on Home fell back to the placeholder note. Only that
 * one path is allowed, since the rest of the origin is the site itself rather than an image.
 */
function isArtworkHost(target: URL) {
	if (target.hostname === "music.youtube.com") return target.pathname.startsWith("/image/");
	return ARTWORK_HOSTS.some((host) => target.hostname.endsWith(host));
}

/**
 * Electron never aborts `request.signal` when the renderer abandons a `protocol.handle` load (a skip,
 * a new `src`, a dropped seek range), and cancelling a `net.fetch` body leaves its request open. What
 * it does do is cancel the body it was handed, so that cancel aborts the fetch here. Without it every
 * abandoned load kept a paused upstream request for the life of the app, until googlevideo had no
 * socket (HTTP/1.1) or flow-control window (HTTP/2) left and every later load waited for bytes that
 * never came, with no error to show for it.
 */
function abandonable(request: Request) {
	const abandoned = new AbortController();
	return {
		signal: AbortSignal.any([request.signal, abandoned.signal]),
		body(upstream: Response) {
			const reader = upstream.body?.getReader();
			if (!reader) return null;
			return new ReadableStream<Uint8Array>({
				async pull(controller) {
					const { done, value } = await reader.read();
					if (done) controller.close();
					else controller.enqueue(value);
				},
				cancel: () => abandoned.abort(),
			});
		},
	};
}

function token() {
	return randomBytes(24).toString("base64url");
}

export class SecureResourceRegistry {
	readonly #media = new Map<string, MediaTarget>();
	readonly #log: (message: string) => void;
	readonly #allowedOrigins: ReadonlySet<string>;

	constructor(options: { log?: (message: string) => void; allowedOrigins?: readonly string[] } = {}) {
		this.#log = options.log ?? (() => undefined);
		this.#allowedOrigins = new Set(options.allowedOrigins ?? []);
	}

	/**
	 * The decks fetch with `crossOrigin="anonymous"`, so a cross-origin stream needs this header or
	 * the element is tainted and the WebAudio graph goes silent. Only origins this app serves are
	 * echoed, never whatever the request happens to claim.
	 */
	#cors(request: Request) {
		const origin = request.headers.get("origin");
		return origin && this.#allowedOrigins.has(origin) ? { "access-control-allow-origin": origin } : undefined;
	}

	registerMedia(target: Omit<MediaTarget, "expiresAt">) {
		const id = token();
		this.#media.set(id, { ...target, expiresAt: Date.now() + MEDIA_ID_LIFETIME_MS });
		this.#prune();
		return `nixie://app/media/${id}`;
	}

	/**
	 * Artwork rides along inside the queue and the playback snapshot, which outlive this process, so
	 * the id carries the upstream URL instead of pointing into a map that dies with it. Public CDN
	 * images, no signature and no identity, and `handleArtwork` still refuses every host but theirs.
	 */
	registerArtwork(url: string) {
		return `nixie://app/artwork/${Buffer.from(url).toString("base64url")}`;
	}

	/**
	 * Every refusal a deck can receive carries no body. Chromium reads the body of a failed range
	 * request as media bytes, asks again from past them and never fires `error`, so an expired id
	 * answered with "Not found" left the element loading forever: the engine went on reporting
	 * `playing` over a frozen clock and silence, and no press could ever reach its recovery.
	 */
	#refuse(request: Request, status: number, headers: Record<string, string> = {}) {
		return new Response(null, { status, headers: { "cache-control": "no-store", ...this.#cors(request), ...headers } });
	}

	async handleMedia(request: Request, id: string) {
		const target = this.#media.get(id);
		if (!target || target.expiresAt < Date.now()) return this.#refuse(request, 404);
		// The type without its codec parameters, which is what an element wants and what a range
		// response has to keep stating.
		const [mimeType = target.fingerprint.mimeType] = target.fingerprint.mimeType.split(";");

		let range: ByteRange | undefined;
		try {
			range = parseByteRange(request.headers.get("range"), target.contentLength);
		} catch {
			return this.#refuse(
				request,
				416,
				target.contentLength ? { "content-range": `bytes */${target.contentLength}` } : undefined
			);
		}

		if (!target.url) return this.#refuse(request, 404);
		const url = new URL(target.url);
		if (range) url.searchParams.set("range", `${range.start}-${range.end}`);
		const load = abandonable(request);
		const upstream = await net
			.fetch(url.toString(), {
				signal: load.signal,
				headers: { "cache-control": "no-store" },
			})
			.catch((error: unknown) => {
				if (!request.signal.aborted) this.#log(`media fetch failed: ${diagnosticReason(error)}`);
				throw error;
			});
		if (!upstream.ok) {
			this.#log(`media fetch rejected: ${upstream.status} itag ${target.fingerprint.itag}`);
			await upstream.body?.cancel().catch(() => undefined);
			return this.#refuse(request, upstream.status);
		}
		const headers = new Headers(upstream.headers);
		headers.set("accept-ranges", "bytes");
		headers.set("cache-control", "no-store");
		headers.set("content-type", mimeType);
		for (const [name, value] of Object.entries(this.#cors(request) ?? {})) headers.set(name, value);
		if (range) {
			headers.set("content-length", String(range.end - range.start + 1));
			headers.set("content-range", `bytes ${range.start}-${range.end}/${target.contentLength ?? "*"}`);
		}
		return new Response(load.body(upstream), { status: range ? 206 : upstream.status, headers });
	}

	async handleArtwork(request: Request, id: string) {
		let target: URL;
		try {
			target = new URL(Buffer.from(id, "base64url").toString());
		} catch {
			return new Response("Not found", { status: 404 });
		}
		const allowed = target.protocol === "https:" && isArtworkHost(target);
		if (!allowed) return new Response("Not found", { status: 404 });
		const load = abandonable(request);
		const upstream = await net.fetch(target.toString(), { signal: load.signal });
		return new Response(load.body(upstream), {
			status: upstream.status,
			headers: {
				// A refusal is about this moment and not about the image, so the next request has to ask again.
				"cache-control": upstream.ok ? "private, max-age=86400" : "no-store",
				"content-type": upstream.headers.get("content-type") ?? "image/jpeg",
			},
		});
	}

	#prune() {
		const now = Date.now();
		for (const [id, value] of this.#media) if (value.expiresAt < now) this.#media.delete(id);
	}
}
