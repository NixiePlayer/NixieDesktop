import type { Album, Artist, HomeDiscoveries, HomeSupermix, MusicEntity, Playlist, RemoteId, Track } from "./contracts";
import { isPlaylist } from "./entities";

/**
 * The rules Home's editions are composed by, with no fetching in them. An edition is the top of Home
 * for one slot of the day. What keeps it from repeating itself is rotation: the artists it starts from
 * and the ones it suggests both rest before they are used again.
 */

const EDITION_HOURS = [6, 18];
/** How long an artist rests after being suggested. */
export const DISCOVERY_REST_MS = 7 * 24 * 60 * 60_000;

const RECENT_ARTISTS = 10;
/** With no discoveries left over to mix in, an edition starts from more artists. */
const SEEDS = 2;
const SEEDS_ALONE = 4;
const RELEASE_ARTISTS = 10;
/** Between two rounds of artists' pages, which is once a day for editions composed at any hour of it. */
const RELEASES_EVERY_MS = 20 * 60 * 60_000;
/** Below this many artists on the shelf the rounds follow each other, or every edition would pick from the same few. */
const SHELF_ARTISTS = 30;
/** How long what an artist's page listed is good for. */
const LISTED_FOR_MS = 3 * 24 * 60 * 60_000;
const RELEASES = 9;
const RELEASES_PER_ARTIST = 2;
/** How many years back a release still counts as a recent one. */
const RECENT_YEARS = 3;
const OTHER_MIXES = 8;
const ARTISTS_PER_SET = 5;
const SONGS_PER_SET = 4;
const MAX_SETS = 6;

function slotAt(now: number, day: number, hour: number) {
	const date = new Date(now);
	// Built from the calendar rather than by adding hours, so a day with a clock change still turns at six.
	return new Date(date.getFullYear(), date.getMonth(), date.getDate() + day, hour).getTime();
}

/** When the slot `now` falls in began. The small hours still belong to the evening before. */
export function editionStart(now: number): number {
	const today = EDITION_HOURS.map((hour) => slotAt(now, 0, hour)).filter((start) => start <= now);
	return today.at(-1) ?? slotAt(now, -1, 18);
}

export function nextEditionStart(now: number): number {
	return EDITION_HOURS.map((hour) => slotAt(now, 0, hour)).find((start) => start > now) ?? slotAt(now, 1, 6);
}

/** Which greeting the time calls for. Six and eighteen are when an edition turns too, and noon is not. */
export function partOfDay(now: number): "morning" | "afternoon" | "evening" {
	const hour = new Date(now).getHours();
	return hour < 6 || hour >= 18 ? "evening" : hour < 12 ? "morning" : "afternoon";
}

/**
 * What a greeting calls an account by. YouTube states one name and not which part of it is the first, so
 * only a name of two words is shortened: a longer one is as likely a channel's as a person's.
 */
export function greetingName(name: string): string {
	const words = name.trim().split(/\s+/u);
	return words.length === 2 && words[0] ? words[0] : name.trim();
}

/** What an artist is remembered by. The name, since a row names an artist far more often than it links one. */
export function artistKey(name: string): string {
	return name.trim().toLowerCase();
}

const songArtistKey = (song: Track) => artistKey(song.artists[0]?.name ?? "");

/** A title without what tells its versions apart, so a cover or a reissue reads as the song it repeats. */
export function titleKey(title: string): string {
	const bare = title
		.toLowerCase()
		.replace(/\s*[([].*?[)\]]/gu, "")
		.replace(/\s+-\s.*$/u, "")
		.trim();
	return bare || title.trim().toLowerCase();
}

/** An artist the account plays, with the songs it was met through. */
export interface PlayedArtist {
	key: string;
	name: string;
	id: RemoteId;
	tracks: [Track, ...Track[]];
}

/** When something was last used, in epoch milliseconds, by `artistKey`. */
export type Used = Record<string, number>;

/** The main artists of a list of plays, in the order they first appear in it. Podcasts are not music. */
export function artistsOf(tracks: Track[]): PlayedArtist[] {
	const artists = new Map<string, PlayedArtist>();
	for (const track of tracks) {
		const [artist] = track.artists;
		// An id is how the artist's releases are asked for, and a row without one names an upload's channel
		// or nobody at all as often as it names a musician.
		if (track.episode || !artist?.id) continue;
		const key = artistKey(artist.name);
		const played = artists.get(key);
		if (played) played.tracks.push(track);
		else artists.set(key, { key, name: artist.name, id: artist.id, tracks: [track] });
	}
	return [...artists.values()];
}

function byLastUse<T extends { key: string }>(list: T[], used: Used): T[] {
	// Sorting is stable, so artists never used keep the order they arrived in.
	return [...list].sort((a, b) => (used[a.key] ?? 0) - (used[b.key] ?? 0));
}

function shuffled<T>(list: T[], random: () => number): T[] {
	return list
		.map((item) => ({ item, order: random() }))
		.sort((a, b) => a.order - b.order)
		.map(({ item }) => item);
}

export interface Seed {
	artist: PlayedArtist;
	track: Track;
}

/**
 * The artists an edition's discoveries start from: one of those played lately, and the rest from
 * everything played before them. Someone who plays the same five artists all week would otherwise be
 * shown the neighbours of those five forever.
 */
export function pickSeeds(
	artists: PlayedArtist[],
	used: Used,
	leftOver: boolean,
	random: () => number = Math.random
): Seed[] {
	const count = leftOver ? SEEDS : SEEDS_ALONE;
	const order = (list: PlayedArtist[]) => byLastUse(shuffled(list, random), used);
	const recent = order(artists.slice(0, RECENT_ARTISTS));
	const older = order(artists.slice(RECENT_ARTISTS));
	const picked = [...recent.slice(0, 1), ...older.slice(0, count - 1)];
	picked.push(...recent.slice(1, 1 + count - picked.length));
	return picked.map((artist) => ({
		artist,
		// Another song of the same artist has other neighbours.
		track: artist.tracks[Math.floor(random() * artist.tracks.length)] ?? artist.tracks[0],
	}));
}

/** The newest records of the artists looked up so far, by `artistKey`, and when each was looked up. */
export type Shelf = Record<string, { at: number; records: Album[] }>;

/**
 * The artists whose pages are worth reading for this edition: the most played, then the next ones, in
 * turns. Mostly none, since records come out far less often than editions do.
 */
export function pickReleaseArtists(artists: PlayedArtist[], shelf: Shelf, now: number): PlayedArtist[] {
	const listed = Object.fromEntries(Object.entries(shelf).map(([key, { at }]) => [key, at]));
	const last = Math.max(0, ...Object.values(listed));
	if (Object.keys(shelf).length >= SHELF_ARTISTS && now - last < RELEASES_EVERY_MS) return [];
	const byPlays = [...artists].sort((a, b) => b.tracks.length - a.tracks.length);
	const due = byPlays.filter(({ key }) => now - (listed[key] ?? 0) >= LISTED_FOR_MS);
	return byLastUse(due, listed).slice(0, RELEASE_ARTISTS);
}

/** What upstream lists beside one song. */
export interface Related {
	songs: Track[];
	artists: Artist[];
}

/** Candidates for discoveries out of one source, each artist with the one it is close to. */
export type Nearby = Pick<HomeDiscoveries, "songs" | "artists">;

export const nearTo = (near: string, { songs, artists }: Related): Nearby => ({
	songs,
	artists: artists.map((artist) => ({ artist, near })),
});

/** Sets nobody looked at, as candidates again, so they mix with what the next edition finds. */
export const unfold = (sets: HomeDiscoveries[]): Nearby => ({
	songs: sets.flatMap(({ songs }) => songs),
	artists: sets.flatMap(({ lead, artists }) => [lead, ...artists]),
});

/** What the account already knows, by `artistKey` and `titleKey`. */
export interface Known {
	artists: Set<string>;
	titles: Set<string>;
}

/** The first of every list, then the second of every list, so one list cannot fill the front. */
function inTurns<T>(lists: T[][]): T[] {
	const longest = Math.max(0, ...lists.map((list) => list.length));
	return Array.from({ length: longest }, (_, index) => lists.flatMap((list) => list.slice(index, index + 1))).flat();
}

/**
 * The discoveries of an edition, as sets that are each a page of one block. No artist is in two of
 * them, neither as a card nor behind a song. Artists that are still resting are left out, unless that
 * leaves nothing: then one set is filled with those that have rested the longest.
 */
export function discoverySets(related: Nearby[], known: Known, shown: Used, now: number): HomeDiscoveries[] {
	const artists = inTurns(
		related.map(({ artists: list }) =>
			list
				.filter(({ artist }) => artist.id && artist.artworkUrl && !known.artists.has(artistKey(artist.name)))
				.map((item) => ({ key: artistKey(item.artist.name), item }))
		)
	);
	const songs = inTurns(
		related.map(({ songs: list }) =>
			list
				.filter(
					(song) =>
						song.artworkUrl &&
						song.artists.length &&
						!song.episode &&
						!song.unavailable &&
						!song.artists.some((artist) => known.artists.has(artistKey(artist.name))) &&
						!known.titles.has(titleKey(song.title))
				)
				.map((song) => ({ key: songArtistKey(song), item: song }))
		)
	);

	const fill = (artistPool: typeof artists, songPool: typeof songs, limit: number) => {
		const sets: HomeDiscoveries[] = [];
		const taken = new Set<string>();
		const take = <T>(pool: { key: string; item: T }[], count: number) => {
			const items: T[] = [];
			for (const { key, item } of pool) {
				if (items.length === count) break;
				if (taken.has(key)) continue;
				taken.add(key);
				items.push(item);
			}
			return items;
		};
		while (sets.length < limit) {
			const [lead, ...others] = take(artistPool, ARTISTS_PER_SET);
			const picked = take(songPool, SONGS_PER_SET);
			if (!lead || others.length < ARTISTS_PER_SET - 1 || picked.length < SONGS_PER_SET) break;
			sets.push({ lead, songs: picked, artists: others });
		}
		return sets;
	};

	const rested = ({ key }: { key: string }) => now - (shown[key] ?? 0) >= DISCOVERY_REST_MS;
	const fresh = fill(artists.filter(rested), songs.filter(rested), MAX_SETS);
	return fresh.length ? fresh : fill(byLastUse(artists, shown), byLastUse(songs, shown), 1);
}

/** Every artist a set of discoveries puts in front of the reader. */
export function discoveryKeys({ lead, songs, artists }: HomeDiscoveries): string[] {
	return [lead, ...artists].map(({ artist }) => artistKey(artist.name)).concat(songs.map(songArtistKey));
}

const newestFirst = (a: Album, b: Album) => Number(b.year) - Number(a.year);

/**
 * What is kept of an artist's page: its newest records, one of each. An instrumental or deluxe edition
 * counts as the record it repeats.
 */
export function newestRecords(albums: Album[]): Album[] {
	const records = new Map<string, Album>();
	for (const album of albums) {
		if (!album.artworkUrl || !Number(album.year)) continue;
		const held = records.get(titleKey(album.title));
		// The shortest title is the record itself: upstream lists an instrumental edition ahead of it.
		if (!held || album.title.length < held.title.length) records.set(titleKey(album.title), album);
	}
	return [...records.values()].sort(newestFirst).slice(0, RELEASES_PER_ARTIST);
}

/**
 * The releases of an edition, off the shelf. Upstream dates a release by its year and nothing finer, so
 * among the recent ones those not `offered` yet go first, then the ones offered longest ago.
 *
 * One per artist comes before any second, since an artist's second is mostly a single off the first,
 * under the same cover. A second still goes ahead of somebody's latest record from years ago, which is
 * no news.
 */
export function latestReleases(shelf: Shelf, offered: Used, now: number): Album[] {
	const recent = new Date(now).getFullYear() - RECENT_YEARS;
	const ranked = Object.values(shelf).flatMap(({ records }) =>
		records.map((album, place) => ({
			album,
			rank: place + (Number(album.year) < recent ? RELEASES_PER_ARTIST : 0),
			at: offered[album.id] ?? 0,
		}))
	);
	// Two artists of the account can share a record.
	const picked = [...new Map(ranked.map((entry) => [entry.album.id, entry])).values()];
	if (picked.length < RELEASES) return [];
	return picked
		.sort((a, b) => a.rank - b.rank || a.at - b.at || newestFirst(a.album, b.album))
		.slice(0, RELEASES)
		.map(({ album }) => album)
		.sort(newestFirst);
}

/**
 * The mixes upstream makes for an account have the same ids in every account and every language, where
 * their titles are localised and, for the personal ones, made up.
 */
const SUPERMIXES: [HomeSupermix["mood"], string][] = [
	["all", "RDTMAK5uy_kset8DisdE7LSD4TNjEVvrKRTmG7a56sY"],
	["energy", "RDTMAK5uy_kskEGBYLWbdi3Z9IdjDoDEI8hEBvHEreM"],
	["relax", "RDTMAK5uy_nzfwl2UYv7htL7wDoxbX8Pp6UAFBd92cQ"],
	["party", "RDTMAK5uy_mdbDcSKYPmWNbqQqaWdaoHAPED-lfd9sc"],
];
/** Discover, new releases, archive, replay. Every edition carries these. */
const STANDING_MIXES = [
	"RDTMAK5uy_n_5IN6hzAOwdCnM8D8rzrs3vDl12UcZpA",
	"RDTMAK5uy_lr0LWzGrq6FU9GIxWvFHTRPQD2LHMqlFA",
	"RDTMAK5uy_mZtXeU08kxXJOUhL0ETdAuZTh1z7aAFAo",
	"RDTMAK5uy_nilrsVWxrKskY0ZUpVZ3zpB0u4LwWTVJ4",
];
/** The account's own numbered mixes, more of them than an edition has room for. */
const PERSONAL_MIXES = [
	"RDTMAK5uy_nGQKSMIkpr4o9VI_2i56pkGliD6FQRo50",
	"RDTMAK5uy_k5UUl0lmrrfrjMpsT0CoMpdcBz1ruAO1k",
	"RDTMAK5uy_nTsa0Irmcu2li2-qHBoZxtrpG9HuC3k_Q",
	"RDTMAK5uy_lfZhS7zmIcmUhsKtkWylKzc0EN0LW90-s",
	"RDTMAK5uy_k78ni6Y4fyyl0r2eiKkBEICh9Q5wJdfXk",
];

const mixId = (playlist: Playlist) => playlist.id.replace(/^VL/, "");

/**
 * Home's mixes, read off upstream's page of them. `turn` moves the personal ones on by one place per
 * edition. Mixes upstream lists and this does not know fill whatever the known ones leave empty.
 */
export function arrangeMixes(
	items: MusicEntity[],
	turn: number
): { supermixes: HomeSupermix[]; others: Playlist[] } | undefined {
	// The same page lists the liked songs, which are no mix.
	const mixes = items.filter(isPlaylist).filter((item) => mixId(item).startsWith("RD"));
	const find = (id: string) => mixes.find((mix) => mixId(mix) === id);
	const known = (ids: string[]) => ids.map(find).filter((mix) => mix !== undefined);
	const supermixes = SUPERMIXES.flatMap(([mood, id]) => {
		const playlist = find(id);
		return playlist ? [{ mood, playlist }] : [];
	});
	const personal = known(PERSONAL_MIXES);
	const first = personal.length ? turn % personal.length : 0;
	const standing = known(STANDING_MIXES);
	const ordered = [
		...standing,
		...[...personal.slice(first), ...personal.slice(0, first)].slice(0, OTHER_MIXES - standing.length),
	];
	const spare = mixes.filter((mix) => !ordered.includes(mix) && !supermixes.some(({ playlist }) => playlist === mix));
	const others = [...ordered, ...spare];
	// The large card is the Supermix, or whatever comes first for an account upstream made none for.
	if (supermixes[0]?.mood !== "all") {
		const lead = others.shift();
		supermixes.splice(0, supermixes.length, ...(lead ? [{ mood: "all" as const, playlist: lead }] : []));
	}
	if (!supermixes.length || others.length < OTHER_MIXES) return;
	return { supermixes, others: others.slice(0, OTHER_MIXES) };
}
