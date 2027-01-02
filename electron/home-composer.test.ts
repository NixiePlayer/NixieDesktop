import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Artist, MusicEntity, MusicQuery, Page, Track } from "../src/shared/contracts";
import { discoveryKeys } from "../src/shared/home-edition";
import { HomeComposer, type HomeSources } from "./home-composer";
import { HomeStore } from "./home-store";

const MORNING = new Date(2027, 0, 5, 9).getTime();
const EVENING = new Date(2027, 0, 5, 19).getTime();

const artist = (name: string): Artist => ({ id: `UC${name}`, name, artworkUrl: `art:${name}` });
const song = (title: string, by: string): Track => ({
	id: `${by}:${title}`,
	title,
	artists: [artist(by)],
	durationSeconds: 200,
	artworkUrl: `art:${title}`,
});
const SUPERMIX = "VLRDTMAK5uy_kset8DisdE7LSD4TNjEVvrKRTmG7a56sY";

let path: string;
let now: number;
let key: string;
let asked: string[];
let sources: HomeSources;

/** An account that played forty artists, with upstream's pages shaped as they come out of the adapter. */
function answer(request: MusicQuery): Page<MusicEntity> {
	if (request.type === "home")
		return {
			items: [],
			sections: [
				{
					title: "From your library",
					more: { label: "More", title: "", browseId: "FEmusic_library_landing", destination: "explore" },
					items: Array.from({ length: 9 }, (_, index) => ({
						id: `MPRE${index}`,
						title: `Held ${index}`,
						artists: [artist("Held")],
					})),
				},
			],
		};
	if (request.type === "explore" && request.browseId === "FEmusic_history")
		return {
			items: [],
			explore: {
				shortcuts: [],
				sections: [
					{
						type: "media",
						layout: "ranked",
						title: "Today",
						items: Array.from({ length: 40 }, (_, index) => song("Known", `Played ${index}`)),
					},
				],
			},
		};
	if (request.type === "explore")
		return {
			items: [SUPERMIX, ...Array.from({ length: 12 }, (_, index) => `VLRDTMAK5uy_${index}`)].map((id) => ({
				id,
				title: id,
			})),
		};
	if (request.type === "playlist" && request.id === SUPERMIX)
		return { items: Array.from({ length: 20 }, (_, index) => song(`Mixed ${index}`, "Anyone")) };
	return { items: [] };
}

const describeQuery = (request: MusicQuery) =>
	request.type === "explore" ? (request.browseId ?? "explore") : "id" in request ? request.id : request.type;

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	path = await mkdtemp(join(tmpdir(), "nixie-home-"));
	now = MORNING;
	key = "account";
	asked = [];
	sources = {
		query: async (request) => {
			asked.push(describeQuery(request));
			return answer(request);
		},
		related: async (trackId) => {
			asked.push(`related ${trackId}`);
			return {
				artists: Array.from({ length: 10 }, (_, index) => artist(`${trackId} near ${index}`)),
				songs: [
					song("Theirs", "Played 3"),
					...Array.from({ length: 20 }, (_, index) => song(`${trackId} song ${index}`, `${trackId} singer ${index}`)),
				],
			};
		},
		releases: async ({ id, name }) => {
			asked.push(`releases ${id}`);
			return ["2024", "2026"].map((year) => ({
				id: `${id}${year}`,
				title: `${name} ${year}`,
				artists: [],
				year,
				artworkUrl: "art",
			}));
		},
	};
});

afterEach(async () => {
	vi.useRealTimers();
	await rm(path, { recursive: true, force: true });
});

const composer = () =>
	new HomeComposer({ store: new HomeStore(path), sources, key: async () => key, log: () => undefined, now: () => now });
const onDisk = async () => JSON.parse(await readFile(join(path, "home.json"), "utf8"));
/** Lets the preparation start, and everything it asks for land. */
async function prepared() {
	await vi.advanceTimersByTimeAsync(5000);
	await vi.waitFor(async () => expect((await onDisk()).next).toBeDefined());
}

describe("an edition", () => {
	it("is composed from every source, and offers nobody the account already plays", async () => {
		const edition = await composer().edition();
		expect(edition?.startsAt).toBe(new Date(2027, 0, 5, 6).getTime());
		expect(edition?.shortcuts).toHaveLength(8);
		expect(edition?.mixes?.supermixes[0]?.playlist.id).toBe(SUPERMIX);
		expect(edition?.mixes?.others).toHaveLength(8);
		expect(edition?.mixes?.covers).toHaveLength(5);
		expect(edition?.releases).toHaveLength(9);
		expect(edition?.discoveries).toHaveLength(3);
		const keys = edition?.discoveries.flatMap(discoveryKeys) ?? [];
		expect(new Set(keys).size).toBe(27);
		expect(keys.filter((name) => name.startsWith("played ") && !name.includes(":"))).toEqual([]);
	});

	it("is answered from disk for the rest of its slot, by the next launch too", async () => {
		const first = await composer().edition();
		asked = [];
		now += 60 * 60_000;
		expect(await composer().edition()).toEqual(first);
		expect(asked).toEqual([]);
		expect((await stat(join(path, "home.json"))).mode & 0o777).toBe(process.platform === "win32" ? 0o666 : 0o600);
	});

	it("gives way to the prepared one without asking for anything", async () => {
		const home = composer();
		const first = await home.edition();
		await prepared();
		home.stop();
		asked = [];
		now = EVENING;
		const second = await composer().edition();
		expect(asked).toEqual([]);
		expect(second?.startsAt).toBe(new Date(2027, 0, 5, 18).getTime());
		const seen = new Set(first?.discoveries.flatMap(discoveryKeys));
		expect(second?.discoveries.flatMap(discoveryKeys).filter((name) => seen.has(name))).toEqual([]);
	});

	it("costs less once there is something to go on", async () => {
		const count = (what: string) => asked.filter((request) => request.startsWith(what)).length;
		const costs: [number, number, number][] = [];
		for (let edition = 0; edition < 6; edition++) {
			now = MORNING + edition * 12 * 60 * 60_000;
			const home = composer();
			await home.edition();
			if (!edition) costs.push([asked.length, count("related"), count("releases")]);
			asked = [];
			await prepared();
			home.stop();
			costs.push([asked.length, count("related"), count("releases")]);
		}
		// The first two are composed together, and the shelf of releases is stocked by the first three.
		expect(costs).toEqual([
			[19, 4, 10],
			[17, 2, 10],
			[17, 2, 10],
			[7, 2, 0],
			[17, 2, 10],
			[7, 2, 0],
			[7, 2, 0],
		]);
	});

	it("is composed once for two readers asking together", async () => {
		const home = composer();
		await Promise.all([home.edition(), home.edition()]);
		expect(asked.filter((request) => request === "FEmusic_history")).toHaveLength(1);
	});

	it("rests whoever is on a page that was looked at, and keeps every page", async () => {
		const home = composer();
		const first = await home.edition();
		const on = (page: number) => first?.discoveries.slice(page, page + 1).flatMap(discoveryKeys) ?? [];
		asked = [];
		expect(Object.keys((await onDisk()).shown).sort()).toEqual(on(0).sort());
		await home.discoveriesSeen(2);
		await home.discoveriesSeen(7);
		expect(Object.keys((await onDisk()).shown).sort()).toEqual([...on(0), ...on(2)].sort());
		expect(asked).toEqual([]);
		expect((await composer().edition())?.discoveries).toEqual(first?.discoveries);
	});

	it("asks for four things at a time at most", async () => {
		let running = 0;
		let most = 0;
		const counted =
			<A extends unknown[], R>(ask: (...args: A) => Promise<R>) =>
			async (...args: A) => {
				most = Math.max(most, ++running);
				await new Promise((resolve) => setImmediate(resolve));
				running -= 1;
				return ask(...args);
			};
		sources = { query: counted(sources.query), related: counted(sources.related), releases: counted(sources.releases) };
		await composer().edition();
		expect(most).toBe(4);
	});
});

describe("when upstream is not well", () => {
	it("keeps showing the last edition when nothing answers", async () => {
		const first = await composer().edition();
		now = EVENING + 24 * 60 * 60_000;
		const down = async () => Promise.reject(new Error("offline"));
		sources = { query: down, related: down, releases: down };
		expect(await composer().edition()).toEqual(first);
	});

	it("answers nothing when there never was one", async () => {
		sources.query = async () => ({ items: [] });
		expect(await composer().edition()).toBeUndefined();
	});

	it("goes on without a source that hangs, and replaces that edition once a whole one is ready", async () => {
		const working = sources.releases;
		sources.releases = () => new Promise(() => {});
		const home = composer();
		const waiting = home.edition();
		await vi.waitFor(() => expect(asked.some((request) => request.startsWith("related"))).toBe(true));
		await vi.advanceTimersByTimeAsync(6000);
		const first = await waiting;
		expect(first?.releases).toEqual([]);
		expect(first?.discoveries).not.toEqual([]);
		sources.releases = working;
		now += 60_000;
		await prepared();
		const second = await home.edition();
		expect(second?.startsAt).toBe(first?.startsAt);
		expect(second?.id).not.toBe(first?.id);
		expect(second?.releases).toHaveLength(9);
	});

	it("offers no discoveries without the history, since nothing tells what is new", async () => {
		const query = sources.query;
		sources.query = (request) =>
			describeQuery(request) === "FEmusic_history"
				? Promise.reject(new Error("no"))
				: describeQuery(request) === "VLLM"
					? Promise.resolve({ items: Array.from({ length: 9 }, (_, index) => song("Liked", `Liked ${index}`)) })
					: query(request);
		const edition = await composer().edition();
		expect(edition?.discoveries).toEqual([]);
		expect(edition?.releases).toHaveLength(9);
	});

	it("keeps the mixes of an account that played nothing", async () => {
		const query = sources.query;
		sources.query = async (request) => (describeQuery(request) === "FEmusic_history" ? { items: [] } : query(request));
		const edition = await composer().edition();
		expect(edition?.mixes).toBeDefined();
		expect(edition?.discoveries).toEqual([]);
		expect(edition?.releases).toEqual([]);
	});

	it("reads a file it cannot make sense of as none", async () => {
		await writeFile(join(path, "home.json"), "{ not json");
		expect(await composer().edition()).toBeDefined();
	});
});

describe("another session", () => {
	it("is never shown what was composed for the last one", async () => {
		await composer().edition();
		asked = [];
		key = "another";
		await composer().edition();
		expect(asked).toContain("FEmusic_history");
		expect((await onDisk()).key).toBe("another");
	});

	it("leaves nothing on disk, not even from an edition still being composed", async () => {
		const home = composer();
		let release = () => {};
		const held = new Promise<void>((resolve) => (release = resolve));
		const related = vi.fn(sources.related);
		sources.related = async (trackId) => {
			const answer = related(trackId);
			await held;
			return answer;
		};
		const waiting = home.edition();
		await vi.waitFor(() => expect(related).toHaveBeenCalled());
		await home.reset();
		release();
		expect(await waiting).toBeUndefined();
		await expect(readFile(join(path, "home.json"))).rejects.toThrow("ENOENT");
	});

	it("shows nothing it was reading for a session that ended meanwhile", async () => {
		await composer().edition();
		const home = composer();
		const load = vi.spyOn(HomeStore.prototype, "load").mockImplementationOnce(async function (this: HomeStore) {
			const file = await this.load();
			await home.reset();
			return file;
		});
		expect(await home.edition()).toBeUndefined();
		load.mockRestore();
	});

	it("composes nothing and keeps nothing while nobody is signed in", async () => {
		const home = new HomeComposer({
			store: new HomeStore(path),
			sources,
			key: () => Promise.reject(new Error("No session")),
			log: () => undefined,
			now: () => now,
		});
		await expect(home.edition()).rejects.toThrow("No session");
		expect(asked).toEqual([]);
		await expect(readFile(join(path, "home.json"))).rejects.toThrow("ENOENT");
	});
});
