import { describe, expect, it, vi } from "vitest";
import type { MusicEntity, Page, Playlist } from "#/shared/contracts";

/** The store is module state, so every test imports a fresh copy of it against its own bridge. */
async function freshLibrary(command: () => Promise<unknown>) {
	vi.resetModules();
	Object.assign(globalThis, { window: { nixie: { music: { command } } } });
	return import("#/lib/library");
}

describe("the library store", () => {
	it("holds what was saved, and puts it back when YouTube Music refuses", async () => {
		const refuse = vi.fn(async () => {
			throw new Error("upstream");
		});
		const { saveToLibrary, isHeld } = await freshLibrary(refuse);

		await expect(saveToLibrary("MPREb_1", true)).resolves.toBe(false);
		expect(isHeld("MPREb_1")).toBe(false);
	});

	it("keeps a save that landed, and lets the same id be taken out again", async () => {
		const { saveToLibrary, setSubscribed, isHeld } = await freshLibrary(async () => ({ ok: true }));

		await saveToLibrary("MPREb_1", true);
		expect(isHeld("MPREb_1")).toBe(true);
		await saveToLibrary("MPREb_1", false);
		expect(isHeld("MPREb_1")).toBe(false);

		// Following an artist is the same fact under another endpoint, and the same store answers for it.
		await setSubscribed("UC_1", true);
		expect(isHeld("UC_1")).toBe(true);
	});

	it("holds what a library page listed, without asking about it", async () => {
		const command = vi.fn(async () => ({ ok: true }));
		const { markHeld, isHeld } = await freshLibrary(command);

		markHeld([
			{ id: "VLPL1", title: "Mix" },
			{ id: "song", title: "Song", artists: [], durationSeconds: 1 },
		]);
		expect(isHeld("VLPL1")).toBe(true);
		// A song is liked rather than held, which the thumbs already answer for.
		expect(isHeld("song")).toBe(false);
		expect(command).not.toHaveBeenCalled();
	});
});

/** A playlist list whose pages land only when the test says so. */
async function pagedLibrary(command: () => Promise<unknown> = async () => ({ ok: true })) {
	const waiting: { continuation?: string; land: (page: Page<MusicEntity>) => void; fail: () => void }[] = [];
	const query = vi.fn(
		(request: { continuation?: string }) =>
			new Promise<Page<MusicEntity>>((resolve, reject) => {
				waiting.push({
					continuation: request.continuation,
					land: resolve,
					fail: () => reject(new Error("upstream")),
				});
			})
	);
	vi.resetModules();
	Object.assign(globalThis, {
		window: { nixie: { auth: { state: async () => ({ status: "authenticated" }) }, music: { command, query } } },
	});
	const library = await import("#/lib/library");
	/** Answers the oldest request still open and lets the store take it. */
	const next = async (page?: Page<MusicEntity>) => {
		await vi.waitFor(() => expect(waiting).not.toHaveLength(0));
		const request = waiting.shift();
		if (!request) throw new Error("Nothing was asked");
		if (page) request.land(page);
		else request.fail();
		await new Promise((resolve) => setTimeout(resolve));
		return request.continuation;
	};
	const ids = () => library.listPlaylists().map((playlist) => playlist.id);
	return { ...library, query, next, ids };
}

const playlist = (id: string, patch: Partial<Playlist> = {}): Playlist => ({ id, title: id, ...patch });

describe("the playlists of the account", () => {
	it("lists each page as it lands, in upstream order and once each", async () => {
		const { readPlaylists, next, ids, isHeld, query } = await pagedLibrary();
		const walk = readPlaylists();
		void readPlaylists();

		expect(await next({ items: [playlist("VLLM", { pinned: true }), playlist("VL1")], continuation: "a" })).toBe(
			undefined
		);
		expect(ids()).toEqual(["VLLM", "VL1"]);
		expect(await next({ items: [playlist("VL1"), playlist("VL2"), playlist("MPSPshow")], continuation: "b" })).toBe(
			"a"
		);
		expect(ids()).toEqual(["VLLM", "VL1", "VL2"]);
		// The last page upstream points at can be empty.
		expect(await next({ items: [] })).toBe("b");
		await walk;

		expect(ids()).toEqual(["VLLM", "VL1", "VL2"]);
		expect(isHeld("VL2")).toBe(true);
		await readPlaylists();
		expect(query).toHaveBeenCalledTimes(3);
	});

	it("keeps what it read when a later page fails, and reads the rest when asked again", async () => {
		const { readPlaylists, next, ids } = await pagedLibrary();
		const walk = readPlaylists();
		await next({ items: [playlist("VL1"), playlist("VL2")], continuation: "a" });
		await next();
		await walk;
		expect(ids()).toEqual(["VL1", "VL2"]);

		void readPlaylists();
		expect(await next({ items: [playlist("VL1"), playlist("VL2")], continuation: "a2" })).toBe(undefined);
		await next({ items: [playlist("VL3")] });
		expect(ids()).toEqual(["VL1", "VL2", "VL3"]);
	});

	it("keeps an add, a rename and a delete made while pages are still landing", async () => {
		const { readPlaylists, addPlaylist, updatePlaylist, removePlaylist, listPlaylists, isHeld, next, ids } =
			await pagedLibrary();
		void readPlaylists();
		await next({ items: [playlist("VLLM", { pinned: true }), playlist("VL1"), playlist("VL2")], continuation: "a" });

		addPlaylist(playlist("VLnew"));
		updatePlaylist("VL1", { title: "Renamed" });
		// Neither of these two is on the rail yet.
		updatePlaylist("VL3", { title: "Renamed early" });
		removePlaylist("VL4");
		expect(ids()).toEqual(["VLLM", "VLnew", "VL1", "VL2"]);

		// Upstream already knows the new one, and still lists the deleted one.
		await next({ items: [playlist("VL3"), playlist("VL4"), playlist("VLnew"), playlist("VL5")] });
		expect(listPlaylists().map(({ id, title }) => [id, title])).toEqual([
			["VLLM", "VLLM"],
			["VLnew", "VLnew"],
			["VL1", "Renamed"],
			["VL2", "VL2"],
			["VL3", "Renamed early"],
			["VL5", "VL5"],
		]);
		expect(isHeld("VL4")).toBe(false);
	});

	it("does not take back a playlist left out of the library before its page landed", async () => {
		const { readPlaylists, saveToLibrary, isHeld, next } = await pagedLibrary();
		void readPlaylists();
		await next({ items: [], continuation: "a" });
		await saveToLibrary("VL1", false);
		await next({ items: [playlist("VL1")] });
		expect(isHeld("VL1")).toBe(false);
	});

	it("lands nothing of the account that was left", async () => {
		const { readPlaylists, resetLibrary, updatePlaylist, listPlaylists, isHeld, next, ids, query } =
			await pagedLibrary();
		void readPlaylists();
		await next({ items: [playlist("VLold")], continuation: "a" });
		updatePlaylist("VLnew", { title: "The old account's edit" });
		resetLibrary();
		expect(ids()).toEqual([]);

		void readPlaylists();
		expect(await next({ items: [playlist("VLold2")], continuation: "b" })).toBe("a");
		expect(ids()).toEqual([]);
		expect(isHeld("VLold2")).toBe(false);
		await next({ items: [playlist("VLnew")] });
		expect(listPlaylists()).toEqual([playlist("VLnew")]);
		// The old walk stopped where it was: its second page asked for no third.
		expect(query).toHaveBeenCalledTimes(3);
	});
});
