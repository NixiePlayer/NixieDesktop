import { describe, expect, it } from "vitest";
import { en } from "../locales/en";
import { it as italian } from "../locales/it";
import type { Album, Artist, Playlist, PlaylistItem, Track } from "./contracts";
import {
	appendPage,
	autoPlaylist,
	byPopularity,
	entityArtwork,
	entityKind,
	entityRank,
	entitySubtitle,
	entityTitle,
	homeShelves,
	shelvesUnder,
	isAlbum,
	isArtist,
	isPlaylist,
	isPlaylistItem,
	isTrack,
	searchAnchor,
	toTracks,
	withKnownArtists,
} from "./entities";

const artist: Artist = { id: "ar1", name: "Artist" };
const track: Track = { id: "t1", title: "Track", artists: [artist], durationSeconds: 180 };
const album: Album = { id: "al1", title: "Album", artists: [artist] };
const playlist: Playlist = { id: "p1", title: "Playlist", itemCount: 2 };
const item: PlaylistItem = { itemId: "i1", track };

describe("entity guards", () => {
	it("assigns every entity kind to exactly one guard", () => {
		const guards = [isTrack, isAlbum, isArtist, isPlaylist, isPlaylistItem];
		for (const entity of [track, album, artist, playlist, item]) {
			expect(guards.filter((guard) => guard(entity))).toHaveLength(1);
		}
	});

	it("labels a mixed search row by what it is", () => {
		expect([track, album, artist, playlist].map((entity) => entityKind(entity, en))).toEqual([
			"Song",
			"Album",
			"Artist",
			"Playlist",
		]);
		expect(entityKind({ ...album, kind: "Single" }, en)).toBe("Single");
		expect(entityKind({ ...track, episode: true }, en)).toBe("Episode");
		expect(entityKind({ id: "MPSPPLdaily", title: "The Daily" }, en)).toBe("Podcast");
		// A search row carries no length, and "0 tracks" would read as an empty playlist.
		expect(entitySubtitle({ id: "p2", title: "Best of" }, en)).toBe("");
	});

	it("unwraps playlist items when flattening a page to a queue", () => {
		expect(toTracks([album, item, artist, track, playlist])).toEqual([track, track]);
	});
});

describe("chart position", () => {
	it("states a number only for a row upstream numbered", () => {
		expect(entityRank({ ...track, rank: 5 })).toBe(5);
		expect(entityRank({ ...artist, rank: 2 })).toBe(2);
		// A row inside a playlist is charted as the song it wraps.
		expect(entityRank({ ...item, track: { ...track, rank: 7 } })).toBe(7);
		// An ordinary shelf row carries none, and nothing charts a release at all.
		expect(entityRank(track)).toBeUndefined();
		expect(entityRank(album)).toBeUndefined();
	});
});

describe("auto-generated playlists", () => {
	it("covers and labels the two nobody made, with or without the browse prefix", () => {
		for (const id of ["VLLM", "LM", "VLSE", "SE"]) {
			expect(autoPlaylist(id, en)?.artworkUrl).toMatch(/^nixie:\/\/app\/artwork\//);
		}
		expect(autoPlaylist("LM", en)?.artworkUrl).toBe(
			`nixie://app/artwork/${Buffer.from("https://www.gstatic.com/youtube/media/ytm/images/pbg/liked-songs-delhi-1200.png").toString("base64url")}`
		);
		expect(autoPlaylist("SE", en)?.artworkUrl).toBe(
			`nixie://app/artwork/${Buffer.from("https://www.gstatic.com/youtube/media/ytm/images/pbg/podcast-queue-delhi-1200.png").toString("base64url")}`
		);
		expect(autoPlaylist("VLLM", en)).toMatchObject({
			title: "Liked music",
			description: "Songs you like in YouTube Music appear here.",
		});
		expect(autoPlaylist("VLSE", en)).toMatchObject({ title: "Episodes for later" });
		// Upstream states this one's cover itself, so only its name and author are ours.
		expect(autoPlaylist("VLRDPN", en)).toEqual({ title: "New episodes", author: "Auto-generated" });
		expect(entityTitle({ id: "VLLM", title: "Liked Music" }, en)).toBe("Liked music");
		expect(entitySubtitle({ id: "VLLM", title: "Liked Music" }, en)).toBe("Auto-generated");
		expect(entityArtwork({ id: "VLSE", title: "Episodes for Later" })).toBe(autoPlaylist("SE", en)?.artworkUrl);
		// Named in the language the app is drawn in, whatever upstream called it.
		expect(entityTitle({ id: "VLLM", title: "Liked Music" }, italian)).toBe("Musica che ti piace");
		expect(entitySubtitle({ id: "VLRDPN", title: "New episodes" }, italian)).toBe("Playlist automatica");
	});

	it("leaves an ordinary playlist to its own cover and author", () => {
		expect(autoPlaylist("VLPLcool", en)).toBeUndefined();
		expect(entityArtwork({ ...playlist, artworkUrl: "nixie://app/artwork/cover" })).toBe("nixie://app/artwork/cover");
		expect(entitySubtitle({ ...playlist, author: "Edoardo" }, en)).toBe("Edoardo");
	});
});

describe("album popularity", () => {
	const reissue: Album = { ...album, id: "al2", title: "Album (Anniversary Edition)" };
	const other: Album = { ...album, id: "al3", title: "Other" };
	const catalogue = [reissue, other, album];

	it("leads with what the ranked lists reach first", () => {
		// A top song names the release it came from, which is the strongest signal on the page.
		expect(byPopularity(catalogue, [{ ...track, album }, other])).toEqual([album, other, reissue]);
	});

	it("keeps upstream's order for anything unranked, and for all of it when nothing ranks", () => {
		expect(byPopularity(catalogue, [other])).toEqual([other, reissue, album]);
		expect(byPopularity(catalogue, [artist, playlist, track])).toEqual(catalogue);
	});
});

describe("search anchor", () => {
	it("anchors an artist on itself and lifts nothing above the ranking", () => {
		expect(searchAnchor(artist)).toEqual({ artistId: "ar1", from: [] });
	});

	it("leads a song with the album it came from, then who made it", () => {
		expect(searchAnchor({ ...track, album })).toEqual({ artistId: "ar1", from: [album, artist] });
		// No album on the row is the common case, and the artist alone is still worth leading with.
		expect(searchAnchor(track)).toEqual({ artistId: "ar1", from: [artist] });
	});

	it("leads an album with its artist", () => {
		expect(searchAnchor(album)).toEqual({ artistId: "ar1", from: [artist] });
	});

	it("claims nothing upstream did not identify", () => {
		// A row that only names an artist in its subtitle carries no id, and an empty id addresses
		// nothing: querying it throws in main, and a card built from it links nowhere.
		const unlinked: Track = { ...track, artists: [{ id: "", name: "Artist" }] };
		expect(searchAnchor(unlinked)).toEqual({ artistId: undefined, from: [] });
		expect(searchAnchor(playlist)).toEqual({ from: [] });
		expect(searchAnchor(item)).toEqual({ from: [] });
		expect(searchAnchor(undefined)).toEqual({ from: [] });
	});
});

describe("artists read off a byline", () => {
	const pictured: Artist = { ...artist, artworkUrl: "nixie://app/artwork/a", listeners: "1M monthly listeners" };

	it("takes the photo from wherever the page already has that artist", () => {
		const { from } = searchAnchor({ ...track, album });
		expect(withKnownArtists(from, [track, { ...pictured, id: "ar2" }, artist, pictured])).toEqual([album, pictured]);
	});

	it("keeps the byline when nothing knows better, and a photo it already has", () => {
		expect(withKnownArtists([artist], [track, album])).toEqual([artist]);
		expect(withKnownArtists([pictured], [{ ...pictured, artworkUrl: "nixie://app/artwork/b" }])).toEqual([pictured]);
	});
});

describe("home feed", () => {
	const shelf = { title: "Listen again", items: [track] };

	it("keeps the shelves upstream sent, and drops the empty ones", () => {
		expect(homeShelves({ items: [], sections: [shelf, { title: "Empty", items: [] }] }, true, en)).toEqual([shelf]);
	});

	it("leads with the shelves worth opening on, and leaves the rest where upstream put them", () => {
		const titles = ["Forgotten favourites", "Listen again", "Albums for you", "New releases", "Quick picks", "Mixed"];
		const page = { items: [], sections: titles.map((title) => ({ title, items: [track] })) };
		expect(homeShelves(page, true, en).map((section) => section.title)).toEqual([
			"Quick picks",
			"New releases",
			"Listen again",
			"Albums for you",
			"Forgotten favourites",
			"Mixed",
		]);
	});

	it("leads an Italian feed the same way", () => {
		const titles = ["Preferiti che non ascolti da un po'", "Ascolta di nuovo", "Scelte rapide"];
		const page = { items: [], sections: titles.map((title) => ({ title, items: [track] })) };
		expect(homeShelves(page, true, italian).map((section) => section.title)).toEqual([
			"Scelte rapide",
			"Ascolta di nuovo",
			"Preferiti che non ascolti da un po'",
		]);
	});

	it("synthesises shelves by kind only for a first page", () => {
		const flat = { items: [track, album, artist, playlist] };
		expect(homeShelves(flat, true, en).map((section) => section.title)).toEqual([
			"Quick picks",
			"Albums",
			"Artists",
			"Playlists",
		]);
		// A later page falling back would file a second "Quick picks" under the first, every scroll.
		expect(homeShelves(flat, false, en)).toEqual([]);
	});

	it("appends a page to the feed it was asked for", () => {
		const grown = appendPage(
			{ key: "", shelves: [shelf], next: "one" },
			"",
			{
				items: [],
				sections: [{ title: "Mixed for you", items: [album] }],
				continuation: "two",
			},
			en
		);
		expect(grown).toEqual({
			key: "",
			shelves: [shelf, { title: "Mixed for you", items: [album] }],
			next: "two",
		});
	});

	it("drops a page that lands after the chip it was requested under changed", () => {
		const state = { key: "relax", shelves: [shelf], next: "one" };
		// Identity, not just equality: nothing re-renders off a page belonging to a feed nobody is
		// looking at any more.
		expect(appendPage(state, "festa", { items: [], sections: [{ title: "Late", items: [album] }] }, en)).toBe(state);
	});

	it("ends the feed on a page that states no continuation, and on one that never arrived", () => {
		expect(appendPage({ key: "", shelves: [], next: "one" }, "", { items: [] }, en).next).toBeUndefined();
		const failed = appendPage({ key: "", shelves: [shelf], next: "one" }, "", undefined, en);
		expect(failed).toEqual({ key: "", shelves: [shelf], next: undefined });
	});
});

describe("the feed under an edition", () => {
	const shelf = (title: string, browseId?: string) => ({
		title,
		items: [{ id: title, title, artists: [] }],
		...(browseId && { more: { label: "More", title, browseId, destination: "explore" as const } }),
	});
	const shelves = [
		shelf("Dalla tua raccolta", "FEmusic_library_landing"),
		shelf("Recap"),
		shelf("Mixtape per te", "FEmusic_mixed_for_you"),
		shelf("Album per te"),
		shelf("Nuove uscite", "FEmusic_new_releases_albums"),
	];
	const shortcuts = [{ id: "one", title: "One", artists: [] }];
	const titles = (list: { title: string }[]) => list.map(({ title }) => title);

	it("keeps upstream's order and leaves out what the edition already shows", () => {
		const mixes = { supermixes: [], covers: [], others: [] };
		expect(titles(shelvesUnder({ shortcuts, mixes }, shelves))).toEqual(["Recap", "Album per te", "Nuove uscite"]);
		expect(titles(shelvesUnder({ shortcuts: [] }, shelves))).toEqual(titles(shelves));
	});

	it("grows in that order too", () => {
		const page = { items: [], sections: shelves };
		expect(titles(appendPage(undefined, "", page, en, false).shelves)).toEqual(titles(shelves));
		expect(titles(appendPage(undefined, "", page, en).shelves)[0]).toBe("Nuove uscite");
	});
});
