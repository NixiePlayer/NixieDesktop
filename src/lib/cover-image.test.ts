import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { coverImage, heldCover } from "./cover-image";

const image = (src: string): MediaImage => ({ src, sizes: "1x1", type: "image/png" });

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("coverImage", () => {
	it("asks again after a failure, and holds what it got", async () => {
		const read = vi.fn((url: string) =>
			read.mock.calls.length < 3 ? Promise.reject(new Error("offline")) : Promise.resolve(image(url))
		);
		const cover = coverImage("nixie:one", new AbortController().signal, read);
		await vi.runAllTimersAsync();
		expect((await cover)?.src).toBe("nixie:one");
		expect(read).toHaveBeenCalledTimes(3);
		expect(heldCover("nixie:one")?.src).toBe("nixie:one");
		expect(heldCover("nixie:other")).toBeUndefined();
	});

	it("holds the playing cover and the next one together", async () => {
		const read = (url: string) => Promise.resolve(image(url));
		const signal = new AbortController().signal;
		for (const url of ["nixie:a", "nixie:b", "nixie:c", "nixie:d", "nixie:e"]) await coverImage(url, signal, read);
		expect(heldCover("nixie:d")?.src).toBe("nixie:d");
		expect(heldCover("nixie:e")?.src).toBe("nixie:e");
		expect(heldCover("nixie:a")).toBeUndefined();
	});

	it("treats an error answer as a failure, whatever its body holds, and gives up the request with the track", async () => {
		const track = new AbortController();
		const fetch = vi.fn((_url: string, _init: RequestInit) => Promise.resolve(new Response("image", { status: 503 })));
		vi.stubGlobal("fetch", fetch);
		const cover = coverImage("nixie:refused", track.signal);
		await vi.advanceTimersByTimeAsync(100);
		track.abort();
		await vi.runAllTimersAsync();
		vi.unstubAllGlobals();
		expect(await cover).toBeUndefined();
		expect(fetch).toHaveBeenCalledExactlyOnceWith("nixie:refused", { signal: track.signal });
	});

	it("falls back to the app's mark, so the previous song's cover never stays", async () => {
		const read = vi.fn((url: string) =>
			url === "nixie:gone" ? Promise.reject(new Error("404")) : Promise.resolve(image(url))
		);
		const signal = new AbortController().signal;
		const cover = coverImage("nixie:gone", signal, read);
		await vi.runAllTimersAsync();
		expect((await cover)?.src).toContain("logo");
		// Not held: the next play of the same track asks for the real one again.
		expect(heldCover("nixie:gone")).toBeUndefined();
		expect((await coverImage(undefined, signal, read))?.src).toContain("logo");
	});

	it("stops asking once the track is gone", async () => {
		const read = vi.fn(() => Promise.reject(new Error("offline")));
		const track = new AbortController();
		const cover = coverImage("nixie:skipped", track.signal, read);
		await vi.advanceTimersByTimeAsync(500);
		track.abort();
		await vi.runAllTimersAsync();
		expect(await cover).toBeUndefined();
		expect(read).toHaveBeenCalledTimes(1);
	});
});
