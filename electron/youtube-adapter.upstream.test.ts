import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Innertube, Log, Platform } from "youtubei.js";
import type { SecureResourceRegistry } from "./media-protocol";
import { YouTubeAdapter } from "./youtube-adapter";

/**
 * The adapter over the real youtubei.js, with only the network replaced: what is asserted here is what
 * leaves the machine and what the library's own parser makes of a raw response.
 */
type Sent = { path: string; headers: Headers; body: Record<string, unknown> };
type Answer = (request: Sent) => unknown;

const BRAND = "100000000000000000001";
const SECOND_BRAND = "100000000000000000002";

let cache: string;
let sent: Sent[];
let answer: Answer;
const create = Innertube.create.bind(Innertube);
const realFetch = Platform.shim.fetch;

beforeEach(async () => {
	Log.setLevel(Log.Level.NONE);
	cache = await mkdtemp(join(tmpdir(), "nixie-upstream-"));
	sent = [];
	Platform.shim.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : input);
		// The session handshake: refused, so the library falls back to a session it makes up locally.
		if (url.pathname === "/sw.js_data" || url.pathname.endsWith("/config")) return new Response("", { status: 404 });
		const request: Sent = {
			path: url.pathname.replace("/youtubei/v1", ""),
			headers: new Headers(init?.headers),
			body: typeof init?.body === "string" ? JSON.parse(init.body) : {},
		};
		sent.push(request);
		const data = answer(request);
		return data === undefined ? new Response("{}", { status: 401 }) : Response.json(data);
	}) as typeof fetch;
	// The player script is a download and an evaluation nothing here depends on.
	vi.spyOn(Innertube, "create").mockImplementation((options) => create({ ...options, retrieve_player: false }));
});

afterEach(async () => {
	Platform.shim.fetch = realFetch;
	vi.restoreAllMocks();
	await rm(cache, { recursive: true, force: true });
});

function adapterFor(session: { accountIndex?: number; pageId?: string } = {}) {
	return new YouTubeAdapter(
		{ registerArtwork: (url: string) => `nixie:${url}` } as unknown as SecureResourceRegistry,
		cache,
		() => Promise.resolve("SAPISID=fake; SID=fake"),
		() => Promise.resolve(session)
	);
}

type Row = {
	name: string;
	authUser?: number;
	pageId?: string;
	handle?: string;
	photo?: string;
	selected?: boolean;
	disabled?: boolean;
	hasChannel?: boolean;
	syncId?: string;
};

/** One `accountItem`, with the tokens public clients read off it. */
const accountItem = (row: Row) => ({
	accountItem: {
		accountName: { simpleText: row.name },
		accountPhoto: {
			thumbnails: [{ url: row.photo ?? `https://yt3.ggpht.com/${row.name}=s108`, width: 108, height: 108 }],
		},
		isSelected: row.selected ?? false,
		isDisabled: row.disabled ?? false,
		hasChannel: row.hasChannel ?? true,
		accountByline: { simpleText: "No subscribers" },
		...(row.handle && { channelHandle: { runs: [{ text: row.handle }] } }),
		serviceEndpoint: {
			clickTrackingParams: "tracking",
			selectActiveIdentityEndpoint: {
				supportedTokens: [
					{ accountStateToken: { hasChannel: true, isMerged: false } },
					...(row.syncId ? [{ datasyncIdToken: { datasyncIdToken: row.syncId } }] : []),
					...(row.pageId === undefined ? [] : [{ pageIdToken: { pageId: row.pageId } }]),
					...(row.authUser === undefined
						? []
						: [
								{
									accountSigninToken: {
										signinUrl: `/signin?action_handle_signin=true&next=%2F%3Fauthuser%3D7&authuser=${row.authUser}${row.pageId ? `&pageid=${row.pageId}` : ""}`,
									},
								},
							]),
				],
			},
		},
	},
});

/** The `getMultiPageMenuAction` an `account/accounts_list` answers with, one section per Google account. */
const accountsList = (...sections: { email?: string; rows: Row[] }[]) => ({
	actions: [
		{
			getMultiPageMenuAction: {
				menu: {
					multiPageMenuRenderer: {
						sections: sections.map(({ email, rows }) => ({
							accountSectionListRenderer: {
								contents: [{ accountItemSectionRenderer: { contents: rows.map(accountItem) } }],
								...(email && { header: { googleAccountHeaderRenderer: { email: { simpleText: email } } } }),
							},
						})),
					},
				},
			},
		},
	],
});

const authUserOf = (request: Sent) => Number(request.headers.get("x-goog-authuser"));

describe("the channels of every signed-in account", () => {
	it("offers each account's own channel and its brand channels, with whose they are", async () => {
		const lists = [
			accountsList({
				email: "home@example.test",
				rows: [
					{ name: "Home", authUser: 0, pageId: "", selected: true, handle: "@home" },
					{ name: "Mixtapes", authUser: 0, pageId: BRAND, handle: "@mixtapes" },
				],
			}),
			accountsList({
				email: "work@example.test",
				rows: [
					{ name: "Work", authUser: 1, selected: true },
					{ name: "Mixtapes", authUser: 1, pageId: SECOND_BRAND, photo: "https://yt3.ggpht.com/Mixtapes=s108" },
				],
			}),
		];
		// Past the end upstream answers for the first account again.
		answer = (request) => lists[authUserOf(request)] ?? lists[0];

		const accounts = await adapterFor().accounts();
		expect(
			accounts.map(({ authUser, pageId, name, handle, owner }) => [authUser, pageId, name, handle, owner])
		).toEqual([
			[0, undefined, "Home", "@home", "home@example.test"],
			// Same name and same photo as the last one: two channels all the same.
			[0, BRAND, "Mixtapes", "@mixtapes", "home@example.test"],
			[1, undefined, "Work", undefined, "work@example.test"],
			[1, SECOND_BRAND, "Mixtapes", undefined, "work@example.test"],
		]);
		expect(accounts[0]?.avatarUrl).toBe("nixie:https://yt3.ggpht.com/Home=s108");
		expect(sent.map((request) => [request.path, authUserOf(request)])).toEqual([
			["/account/accounts_list", 0],
			["/account/accounts_list", 1],
			["/account/accounts_list", 2],
		]);
		// Asked as the account itself, whichever channel is linked.
		expect(sent.every((request) => !request.headers.has("x-goog-pageid"))).toBe(true);
	});

	it("takes each account's rows from its own index when one list names them all", async () => {
		const all = accountsList(
			{ email: "home@example.test", rows: [{ name: "Home", authUser: 0 }] },
			{ email: "work@example.test", rows: [{ name: "Work", authUser: 1 }] }
		);
		answer = () => all;
		expect((await adapterFor().accounts()).map((account) => [account.authUser, account.name, account.owner])).toEqual([
			[0, "Home", "home@example.test"],
			[1, "Work", "work@example.test"],
		]);
	});

	it("leaves out what cannot be used as itself, and keeps an account that has no channel of its own", async () => {
		answer = (request) =>
			authUserOf(request) === 0
				? accountsList({
						rows: [
							{ name: "Home", authUser: 0, hasChannel: false },
							{ name: "Disabled", authUser: 0, pageId: BRAND, disabled: true },
							{ name: "No channel", authUser: 0, pageId: SECOND_BRAND, hasChannel: false },
							{ name: "Unsendable", authUser: 0, pageId: "not a page id" },
							// No id of any kind: chosen, it would speak as the account's own channel.
							{ name: "Nameless brand", authUser: 0 },
							{ name: "Synced", authUser: 0, pageId: "", syncId: "300000000000000000003||400000000000000000004" },
						],
					})
				: undefined;
		expect((await adapterFor().accounts()).map(({ name, pageId, owner }) => [name, pageId, owner])).toEqual([
			["Home", undefined, undefined],
			// One Google account behind all of them, so none has to say whose it is.
			["Synced", "300000000000000000003", undefined],
		]);
	});

	it("goes past an account whose every row is disabled", async () => {
		const lists = [
			accountsList({ rows: [{ name: "Managed", authUser: 0, disabled: true }] }),
			accountsList({ rows: [{ name: "Home", authUser: 1 }] }),
		];
		answer = (request) => lists[authUserOf(request)];
		expect((await adapterFor().accounts()).map(({ name, authUser }) => [name, authUser])).toEqual([["Home", 1]]);
	});

	it("ends on a repeated list even when upstream names no account on it", async () => {
		const photo = "https://yt3.ggpht.com/same=s108";
		const lists = [
			accountsList({ rows: [{ name: "Alex", photo, syncId: "1||" }] }),
			accountsList({ rows: [{ name: "Alex", photo, syncId: "2||" }] }),
		];
		answer = (request) => lists[authUserOf(request)] ?? lists[0];
		// Two people with one name and one photo are two accounts, and the third answer is the first again.
		expect((await adapterFor().accounts()).map((account) => account.authUser)).toEqual([0, 1]);
		expect(sent).toHaveLength(3);
	});

	it("lists nothing for a session that is signed out", async () => {
		answer = () => undefined;
		expect(await adapterFor().accounts()).toEqual([]);
		expect(sent).toHaveLength(1);
	});
});

describe("speaking as a brand channel", () => {
	const player = {
		playabilityStatus: { status: "OK" },
		videoDetails: { videoId: "dQw4w9WgXcQ", title: "Song", lengthSeconds: "200", thumbnail: { thumbnails: [] } },
		playbackTracking: {
			videostatsPlaybackUrl: { baseUrl: "https://s.youtube.com/api/stats/playback?docid=dQw4w9WgXcQ" },
			videostatsWatchtimeUrl: { baseUrl: "https://s.youtube.com/api/stats/watchtime?docid=dQw4w9WgXcQ" },
		},
	};
	const identityOf = (request: Sent) => ({
		authUser: request.headers.get("x-goog-authuser"),
		pageId: request.headers.get("x-goog-pageid"),
		onBehalfOfUser: (request.body.context as { user: { onBehalfOfUser?: string } } | undefined)?.user.onBehalfOfUser,
	});

	it("names it on every request: browse, player, rating, account list and the history reports", async () => {
		answer = (request) =>
			request.path === "/player" ? player : { contents: { sectionListRenderer: { contents: [] } } };
		const adapter = adapterFor({ accountIndex: 1, pageId: BRAND });
		await adapter.query({ type: "library", filter: "playlists" });
		await adapter.rating("dQw4w9WgXcQ");
		await adapter.entitled();
		await adapter.command({ type: "rate", trackId: "dQw4w9WgXcQ", rating: "like" });
		await adapter.command({ type: "subscribe", artistId: "UCexample", subscribed: true });
		await adapter.command({ type: "history", trackId: "dQw4w9WgXcQ", positionSeconds: 30 });
		await adapter.account();

		const paths = sent.map((request) => request.path);
		for (const path of [
			"/browse",
			"/next",
			"/player",
			"/like/like",
			"/subscription/subscribe",
			"/account/accounts_list",
		])
			expect(paths).toContain(path);
		expect(paths).toContain("/api/stats/playback");
		expect(paths).toContain("/api/stats/watchtime");
		for (const request of sent) {
			const report = request.path.startsWith("/api/stats/");
			// A report is a GET, so the header is all it can carry.
			expect([request.path, identityOf(request)]).toEqual([
				request.path,
				{ authUser: "1", pageId: BRAND, onBehalfOfUser: report ? undefined : BRAND },
			]);
		}
	});

	it("never reaches the session cache, so the main channel does not inherit it", async () => {
		answer = () => ({});
		await adapterFor({ pageId: BRAND }).rating("dQw4w9WgXcQ");
		// The second session is the one read back from the cache the first one wrote.
		expect(await readdir(cache)).toContain("innertube_session_data");
		sent = [];
		await adapterFor().rating("dQw4w9WgXcQ");
		expect(sent.map(identityOf)).toEqual([{ authUser: "0", pageId: null, onBehalfOfUser: undefined }]);
	});

	it("builds a new session when only the channel changes", async () => {
		answer = () => ({});
		const session: { pageId?: string } = {};
		const adapter = adapterFor(session);
		await adapter.rating("dQw4w9WgXcQ");
		session.pageId = BRAND;
		await adapter.rating("dQw4w9WgXcQ");
		session.pageId = undefined;
		await adapter.rating("dQw4w9WgXcQ");
		expect(sent.map((request) => identityOf(request).pageId)).toEqual([null, BRAND, null]);
	});

	it("shows the chosen channel's own name, and no name rather than another channel's", async () => {
		answer = () =>
			accountsList({
				rows: [
					{ name: "Home", authUser: 0, selected: true },
					{ name: "Mixtapes", authUser: 0, pageId: BRAND },
				],
			});
		expect(await adapterFor({ pageId: BRAND }).account()).toEqual({
			accountName: "Mixtapes",
			avatarUrl: "nixie:https://yt3.ggpht.com/Mixtapes=s108",
		});
		expect((await adapterFor().account())?.accountName).toBe("Home");
		expect(await adapterFor({ pageId: SECOND_BRAND }).account()).toBeUndefined();
	});
});
