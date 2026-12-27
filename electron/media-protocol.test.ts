import { net } from "electron";
import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ net: { fetch: vi.fn(async () => new Response("image", { status: 200 })) } }));

const { SecureResourceRegistry } = await import("./media-protocol");
const { MEDIA_ID_LIFETIME_MS } = await import("../src/shared/contracts");

function artworkId(url: string) {
	return new URL(new SecureResourceRegistry().registerArtwork(url)).pathname.split("/").at(-1) ?? "";
}

describe("artwork", () => {
	it("serves a YouTube CDN thumbnail through a fresh registry, the way a restart sees it", async () => {
		for (const url of [
			"https://lh3.googleusercontent.com/cover=w544-h544",
			// Liked music and saved episodes, the only two covers YouTube Music draws itself.
			"https://www.gstatic.com/youtube/media/ytm/images/pbg/liked-music-@576.png",
			// The collage YouTube Music draws for a mix, served from the site's own origin.
			"https://music.youtube.com/image/mixart?r=ENgEGNgEMh0IBxoKL20",
		]) {
			const response = await new SecureResourceRegistry().handleArtwork(new Request("nixie://app/"), artworkId(url));
			expect(response.status, url).toBe(200);
		}
	});

	it("refuses any other host, so the id is artwork and not a proxy", async () => {
		for (const url of [
			"https://example.test/cover.jpg",
			"http://i.ytimg.com/cover.jpg",
			"file:///etc/passwd",
			// The mix collages are one path on that origin, not a door onto the rest of the site.
			"https://music.youtube.com/playlist?list=LM",
		]) {
			const response = await new SecureResourceRegistry().handleArtwork(new Request("nixie://app/"), artworkId(url));
			expect(response.status, url).toBe(404);
		}
	});

	it("lets a cover be kept, and never a refusal", async () => {
		const id = artworkId("https://i.ytimg.com/cover.jpg");
		const ask = async () =>
			(await new SecureResourceRegistry().handleArtwork(new Request("nixie://app/"), id)).headers.get("cache-control");
		expect(await ask()).toContain("max-age");
		vi.mocked(net.fetch).mockResolvedValueOnce(new Response(null, { status: 503 }));
		expect(await ask()).toBe("no-store");
	});
});

describe("remote media", () => {
	it("preserves an upstream rejection instead of presenting its body as a byte range", async () => {
		const cancel = vi.fn();
		vi.mocked(net.fetch).mockResolvedValueOnce(
			new Response(new ReadableStream({ cancel }), {
				status: 403,
				headers: { "content-length": "9", "content-type": "text/plain" },
			})
		);
		const log = vi.fn();
		const registry = new SecureResourceRegistry({ log });
		const url = registry.registerMedia({
			url: "https://example.test/audio",
			contentLength: 10,
			fingerprint: {
				itag: 251,
				mimeType: 'audio/webm; codecs="opus"',
				codec: "opus",
				bitrate: 128_000,
				durationMs: 1_000,
			},
		});
		const id = new URL(url).pathname.split("/").at(-1) ?? "";

		const response = await registry.handleMedia(new Request(url, { headers: { range: "bytes=2-5" } }), id);

		expect(response.status).toBe(403);
		expect(response.headers.get("content-range")).toBeNull();
		expect(response.headers.get("content-length")).toBeNull();
		expect(cancel).toHaveBeenCalledOnce();
		expect(log).toHaveBeenCalledWith("media fetch rejected: 403 itag 251");
	});

	it("aborts the upstream fetch once the deck abandons the body", async () => {
		// Electron never aborts `request.signal` for an abandoned load, it only cancels the body it was given.
		vi.mocked(net.fetch).mockResolvedValueOnce(new Response(new ReadableStream(), { status: 200 }));
		const registry = new SecureResourceRegistry();
		const url = registry.registerMedia({
			url: "https://example.test/audio",
			contentLength: 10,
			fingerprint: { itag: 251, mimeType: "audio/webm", codec: "opus", bitrate: 128_000, durationMs: 1_000 },
		});
		const id = new URL(url).pathname.split("/").at(-1) ?? "";

		const response = await registry.handleMedia(new Request(url), id);
		const signal = vi.mocked(net.fetch).mock.lastCall?.[1]?.signal;
		expect(signal?.aborted).toBe(false);
		await response.body?.cancel();

		expect(signal?.aborted).toBe(true);
	});

	it("refuses an expired id with no body, so the deck errors instead of reading it as audio", async () => {
		vi.useFakeTimers();
		try {
			const registry = new SecureResourceRegistry({ allowedOrigins: ["http://localhost:5173"] });
			const url = registry.registerMedia({
				url: "https://example.test/audio",
				contentLength: 10,
				fingerprint: { itag: 251, mimeType: "audio/webm", codec: "opus", bitrate: 128_000, durationMs: 1_000 },
			});
			const id = new URL(url).pathname.split("/").at(-1) ?? "";
			const request = () => new Request(url, { headers: { range: "bytes=4-", origin: "http://localhost:5173" } });

			vi.setSystemTime(Date.now() + MEDIA_ID_LIFETIME_MS + 1);
			const response = await registry.handleMedia(request(), id);
			expect(response.status).toBe(404);
			expect(response.body).toBeNull();
			expect(response.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");

			const unknown = await registry.handleMedia(request(), "gone");
			expect(unknown.status).toBe(404);
			expect(unknown.body).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it("refuses an unsatisfiable range with no body and the length it can serve", async () => {
		const registry = new SecureResourceRegistry();
		const url = registry.registerMedia({
			url: "https://example.test/audio",
			contentLength: 10,
			fingerprint: { itag: 251, mimeType: "audio/webm", codec: "opus", bitrate: 128_000, durationMs: 1_000 },
		});
		const id = new URL(url).pathname.split("/").at(-1) ?? "";

		const response = await registry.handleMedia(new Request(url, { headers: { range: "bytes=50-" } }), id);

		expect(response.status).toBe(416);
		expect(response.body).toBeNull();
		expect(response.headers.get("content-range")).toBe("bytes */10");
	});
});

it("records transport failures without the signed URL and preserves the rejection", async () => {
	const error = new TypeError("https://private.test/?signature=secret", { cause: { code: "ECONNRESET" } });
	vi.mocked(net.fetch).mockRejectedValueOnce(error);
	const log = vi.fn();
	const registry = new SecureResourceRegistry({ log });
	const url = registry.registerMedia({
		url: "https://example.test/audio",
		contentLength: 10,
		fingerprint: { itag: 251, mimeType: "audio/webm", codec: "opus", bitrate: 128000, durationMs: 1000 },
	});
	const id = new URL(url).pathname.split("/").at(-1)!;
	await expect(registry.handleMedia(new Request(url), id)).rejects.toBe(error);
	expect(log).toHaveBeenCalledExactlyOnceWith("media fetch failed: TypeError / ECONNRESET");
});
