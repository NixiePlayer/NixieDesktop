import { describe, expect, it } from "vitest";
import type { Album, Artist, Playlist, Track } from "./contracts";
import {
	arrangeMixes,
	artistKey,
	artistsOf,
	discoveryKeys,
	discoverySets,
	editionStart,
	greetingName,
	latestReleases,
	nearTo,
	newestRecords,
	partOfDay,
	nextEditionStart,
	pickReleaseArtists,
	pickSeeds,
	titleKey,
	unfold,
	type Nearby,
	type Shelf,
	type Used,
} from "./home-edition";

const HOUR = 60 * 60_000;
const at = (day: number, hour: number, minute = 0) => new Date(2027, 0, day, hour, minute).getTime();

const artist = (name: string): Artist => ({ id: `UC${name}`, name, artworkUrl: `art:${name}` });
const song = (title: string, by: string, extra: Partial<Track> = {}): Track => ({
	id: `${by}:${title}`,
	title,
	artists: [artist(by)],
	durationSeconds: 200,
	artworkUrl: `art:${title}`,
	...extra,
});
const album = (title: string, year?: string): Album => ({
	id: `MPRE${title}`,
	title,
	artists: [],
	year,
	artworkUrl: "art",
});

/** A repeatable stand-in for `Math.random`. */
function seeded(seed = 1) {
	let state = seed;
	return () => (state = (state * 16_807) % 2_147_483_647) / 2_147_483_647;
}

describe("edition times", () => {
	it("turns at six and eighteen", () => {
		expect(editionStart(at(5, 5, 59))).toBe(at(4, 18));
		expect(editionStart(at(5, 6))).toBe(at(5, 6));
		expect(editionStart(at(5, 17, 59))).toBe(at(5, 6));
		expect(editionStart(at(5, 18))).toBe(at(5, 18));
		expect(editionStart(at(5, 23))).toBe(at(5, 18));
		expect(nextEditionStart(at(5, 2))).toBe(at(5, 6));
		expect(nextEditionStart(at(5, 12))).toBe(at(5, 18));
		expect(nextEditionStart(at(5, 18))).toBe(at(6, 6));
	});

	it("holds across a year, clock changes included", () => {
		for (let now = at(1, 0); now < at(366, 0); now += HOUR / 2) {
			const start = editionStart(now);
			const next = nextEditionStart(now);
			expect(start <= now && now < next).toBe(true);
			expect(editionStart(next - 1)).toBe(start);
			expect([6, 18]).toContain(new Date(start).getHours());
		}
	});
});

describe("the greeting", () => {
	it("changes at six, noon and eighteen", () => {
		expect([0, 5, 6, 11, 12, 17, 18, 23].map((hour) => partOfDay(at(5, hour, 59)))).toEqual([
			"evening",
			"evening",
			"morning",
			"morning",
			"afternoon",
			"afternoon",
			"evening",
			"evening",
		]);
	});

	it("uses the first name of a person, and the whole name of anything else", () => {
		expect(["Ada Lovelace", "AdaMakes", "Late Night Tapes", " Ada  Lovelace "].map(greetingName)).toEqual([
			"Ada",
			"AdaMakes",
			"Late Night Tapes",
			"Ada",
		]);
	});
});

describe("seeds", () => {
	const played = artistsOf(Array.from({ length: 70 }, (_, index) => song("One", `Artist ${index}`)));

	it("reads the main artists in order and leaves out podcasts and unlinked names", () => {
		const list = artistsOf([
			song("A", "Muse"),
			song("Episode", "Show", { episode: true }),
			song("B", "muse"),
			song("C", "Nobody", { artists: [{ id: "", name: "Nobody" }] }),
			song("D", "Blur"),
		]);
		expect(list.map(({ name, tracks }) => [name, tracks.length])).toEqual([
			["Muse", 2],
			["Blur", 1],
		]);
	});

	it("takes one recent artist and the rest from the older ones, and repeats none of a group before the others", () => {
		const used: Used = {};
		const random = seeded();
		const older: string[] = [];
		const recent: string[] = [];
		for (let edition = 1; edition <= 20; edition++) {
			const seeds = pickSeeds(played, used, false, random).map(({ artist: picked }) => picked);
			expect(seeds).toHaveLength(4);
			const fromRecent = seeds.filter((picked) => played.indexOf(picked) < 10);
			expect(fromRecent).toHaveLength(1);
			recent.push(...fromRecent.map(({ key }) => key));
			older.push(...seeds.filter((picked) => !fromRecent.includes(picked)).map(({ key }) => key));
			for (const { key } of seeds) used[key] = edition;
		}
		expect(new Set(recent.slice(0, 10)).size).toBe(10);
		expect(new Set(older).size).toBe(60);
	});

	it("fills from the recent ones when little else was played, and copes with nothing", () => {
		expect(pickSeeds(played.slice(0, 5), {}, false, seeded())).toHaveLength(4);
		expect(new Set(pickSeeds(played.slice(0, 5), {}, false, seeded()).map((seed) => seed.artist.key)).size).toBe(4);
		expect(pickSeeds(played.slice(0, 2), {}, false, seeded())).toHaveLength(2);
		expect(pickSeeds([], {}, false, seeded())).toEqual([]);
	});

	it("needs half as many when discoveries are left over", () => {
		const seeds = pickSeeds(played, {}, true, seeded()).map(({ artist: picked }) => played.indexOf(picked));
		expect(seeds).toHaveLength(2);
		expect(seeds.filter((place) => place < 10)).toHaveLength(1);
	});
});

describe("discoveries", () => {
	const nobody = { artists: new Set<string>(), titles: new Set<string>() };
	const related = (prefix: string, count = 12): Nearby =>
		nearTo(prefix, {
			artists: Array.from({ length: count }, (_, index) => artist(`${prefix} act ${index}`)),
			songs: Array.from({ length: count }, (_, index) => song(`${prefix} song ${index}`, `${prefix} singer ${index}`)),
		});

	it("mixes every seed into the first set and puts no artist in two places", () => {
		const sets = discoverySets(
			["a", "b", "c", "d"].map((name) => related(name)),
			nobody,
			{},
			1e12
		);
		expect(sets.length).toBe(6);
		for (const { lead, artists, songs } of sets.slice(0, 1)) {
			expect(new Set([lead, ...artists].map(({ near }) => near)).size).toBe(4);
			expect(artists).toHaveLength(4);
			expect(songs).toHaveLength(4);
		}
		const keys = sets.flatMap(discoveryKeys);
		expect(new Set(keys).size).toBe(keys.length);
	});

	it("leaves out known artists, covers of known songs, and what cannot be drawn or played", () => {
		const source = related("a");
		source.artists.unshift(
			{ artist: artist("Muse"), near: "a" },
			{ artist: { id: "UCx", name: "No picture" }, near: "a" }
		);
		source.songs.unshift(
			song("Starlight", "Muse"),
			song("Give Me Novacaine (Acoustic)", "Cover Band"),
			song("Gone", "Gone", { unavailable: true }),
			song("Feature", "New", { artists: [artist("New"), artist("Muse")] })
		);
		const known = {
			artists: new Set(["muse"]),
			titles: new Set([titleKey("Give Me Novacaine / She's a Rebel"), "give me novacaine"]),
		};
		const keys = discoverySets([source], known, {}, 1e12).flatMap(discoveryKeys);
		for (const name of ["Muse", "No picture", "Cover Band", "Gone", "New"]) expect(keys).not.toContain(artistKey(name));
	});

	it("repeats nobody within a week of editions", () => {
		const shown: Used = {};
		const offered = new Set<string>();
		for (let edition = 0; edition < 14; edition++) {
			const now = at(1, 6) + edition * 12 * HOUR;
			// Seeds come back within the week, as the recent ones do, and their neighbours with them.
			const seeds = [0, 1, 2, 3].map((index) => related(`seed ${(edition * 4 + index) % 36}`));
			const keys = discoverySets(seeds, nobody, shown, now).slice(0, 1).flatMap(discoveryKeys);
			expect(keys).toHaveLength(9);
			for (const key of keys) {
				expect(offered.has(key)).toBe(false);
				offered.add(key);
				shown[key] = now;
			}
		}
	});

	it("hands unseen sets to the next edition, where they mix with new ones", () => {
		const first = discoverySets(
			["a", "b", "c", "d"].map((name) => related(name)),
			nobody,
			{},
			1e12
		);
		const spare = first.splice(3);
		expect(spare).toHaveLength(3);
		const next = discoverySets([related("e"), related("f"), unfold(spare)], nobody, {}, 1e12);
		const lead = next[0];
		const near = new Set([lead?.lead, ...(lead?.artists ?? [])].map((entry) => entry?.near));
		expect(near.size).toBeGreaterThanOrEqual(3);
		const kept = new Set(first.flatMap(discoveryKeys));
		expect(next.flatMap(discoveryKeys).filter((key) => kept.has(key))).toEqual([]);
	});

	it("falls back to the ones that rested longest, and to nothing when there are too few", () => {
		const source = related("a", 9);
		const shown = Object.fromEntries(
			[
				...source.artists.map((near) => near.artist.name),
				...source.songs.flatMap((track) => track.artists.map(({ name }) => name)),
			].map((name, index) => [artistKey(name), 1e12 - index * 1000])
		);
		const sets = discoverySets([source], nobody, shown, 1e12);
		expect(sets).toHaveLength(1);
		expect(sets[0]?.lead.artist.name).toBe("a act 8");
		expect(discoverySets([related("a", 3)], nobody, {}, 1e12)).toEqual([]);
		expect(discoverySets([], nobody, {}, 1e12)).toEqual([]);
	});
});

describe("releases", () => {
	const now = at(5, 12);
	const titles = (list: Album[]) => list.map(({ title }) => title);
	const shelfOf = (pages: Album[][], listedAt = now): Shelf =>
		Object.fromEntries(
			pages.map((albums, index) => [`artist ${index}`, { at: listedAt, records: newestRecords(albums) }])
		);
	const played = artistsOf(Array.from({ length: 70 }, (_, index) => song("One", `Artist ${index}`)));

	it("keeps the two newest records of an artist, and one of each record's versions", () => {
		const page = [
			album("Drones", "2015"),
			album("Wow (Instrumental)", "2026"),
			album("Wow", "2026"),
			album("Undated"),
			album("Single", "2025"),
		];
		expect(titles(newestRecords(page))).toEqual(["Wow", "Single"]);
	});

	it("looks up the most played first, then the next ones, once a day and nobody twice in a week", () => {
		const list = artistsOf([song("1", "Rare"), ...["1", "2", "3"].map((title) => song(title, "Often"))]);
		expect(pickReleaseArtists(list, {}, now).map(({ name }) => name)).toEqual(["Often", "Rare"]);
		const shelf: Shelf = {};
		const asked: number[] = [];
		const seen: string[] = [];
		for (let edition = 0; edition < 13; edition++) {
			const time = now + edition * 12 * HOUR;
			const picked = pickReleaseArtists(played, shelf, time);
			asked.push(picked.length);
			for (const { key } of picked) {
				seen.push(key);
				shelf[key] = { at: time, records: [] };
			}
		}
		// Three rounds in a row stock the shelf, and then it is one a day.
		expect(asked).toEqual([10, 10, 10, 0, 10, 0, 10, 0, 10, 0, 10, 0, 10]);
		expect(new Set(seen.slice(0, 70)).size).toBe(70);
	});

	it("does not look the same few artists up at every edition", () => {
		const shelf: Shelf = Object.fromEntries(played.slice(0, 5).map(({ key }) => [key, { at: now, records: [] }]));
		expect(pickReleaseArtists(played.slice(0, 5), shelf, now + 12 * HOUR)).toEqual([]);
		expect(pickReleaseArtists(played.slice(0, 5), shelf, now + 72 * HOUR)).toHaveLength(5);
	});

	it("takes one record per artist before any second, newest first", () => {
		const pages = Array.from({ length: 10 }, (_, index) => [
			album(`First ${index}`, index ? "2025" : "2026"),
			album(`Second ${index}`, "2025"),
		]);
		expect(titles(latestReleases(shelfOf(pages), {}, now))).toEqual(
			Array.from({ length: 9 }, (_, index) => `First ${index}`)
		);
	});

	it("goes through every artist's latest before it offers one again", () => {
		const shelf = shelfOf(
			Array.from({ length: 27 }, (_, index) => [album(`Record ${index}`, `${2024 + (index % 3)}`)])
		);
		const offered: Used = {};
		const seen = [1, 2, 3].flatMap((time) => {
			const list = latestReleases(shelf, offered, now);
			for (const { id } of list) offered[id] = time;
			return titles(list);
		});
		expect(new Set(seen).size).toBe(27);
		expect(seen.slice(0, 9).every((title) => Number(title.slice(7)) % 3 === 2)).toBe(true);
	});

	it("fills with second records before it goes back to old ones", () => {
		const recent = ["a", "b", "c", "d"].map((name) => [album(`${name}1`, "2026"), album(`${name}2`, "2024")]);
		const old = ["x", "y"].map((name, index) => [album(name, `${1990 + index}`)]);
		const list = latestReleases(shelfOf([...old, ...recent]), {}, now);
		expect(titles(list)).toEqual(["a1", "b1", "c1", "d1", "a2", "b2", "c2", "d2", "y"]);
	});

	it("is absent when it cannot fill its grid, and counts a shared record once", () => {
		expect(latestReleases(shelfOf([[album("One", "2026")]]), {}, now)).toEqual([]);
		expect(latestReleases(shelfOf(Array.from({ length: 9 }, () => [album("One", "2026")])), {}, now)).toEqual([]);
	});
});

describe("mixes", () => {
	const mix = (id: string, title = id): Playlist => ({ id: `VL${id}`, title });
	const SUPER = "RDTMAK5uy_kset8DisdE7LSD4TNjEVvrKRTmG7a56sY";
	const ENERGY = "RDTMAK5uy_kskEGBYLWbdi3Z9IdjDoDEI8hEBvHEreM";
	const DISCOVER = "RDTMAK5uy_n_5IN6hzAOwdCnM8D8rzrs3vDl12UcZpA";
	const PERSONAL = ["nGQKSMIkpr4o9VI_2i56pkGliD6FQRo50", "k5UUl0lmrrfrjMpsT0CoMpdcBz1ruAO1k"].map(
		(id) => `RDTMAK5uy_${id}`
	);
	const spare = Array.from({ length: 10 }, (_, index) => mix(`RDTMAK5uy_other${index}`));

	it("recognises the mixes by id, leaves the liked songs out and moves the personal ones on", () => {
		const page = [
			{ id: "VLLM", title: "Liked" },
			mix(SUPER),
			mix(ENERGY),
			...PERSONAL.map((id) => mix(id)),
			...spare,
			mix(DISCOVER),
		];
		const first = arrangeMixes(page, 0);
		expect(first?.supermixes.map(({ mood }) => mood)).toEqual(["all", "energy"]);
		expect(first?.others.map(({ id }) => id.slice(2)).slice(0, 3)).toEqual([DISCOVER, ...PERSONAL]);
		expect(first?.others).toHaveLength(8);
		const second = arrangeMixes(page, 1);
		expect(second?.others.map(({ id }) => id.slice(2)).slice(1, 3)).toEqual([PERSONAL[1], PERSONAL[0]]);
	});

	it("leads with the first mix there is when there is no Supermix, and is absent when there are too few", () => {
		const page = arrangeMixes([mix(DISCOVER), mix(ENERGY), ...spare], 0);
		expect(page?.supermixes).toEqual([{ mood: "all", playlist: mix(DISCOVER) }]);
		expect(page?.others).toHaveLength(8);
		expect(arrangeMixes([mix(SUPER), mix(DISCOVER)], 0)).toBeUndefined();
		expect(arrangeMixes([], 0)).toBeUndefined();
	});
});
