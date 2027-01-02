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
		if (data instanceof Response) return data;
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

/** One tile of a library grid. A playlist's cover is square and a video list's is a still. */
const tile = (id: string, title: string, cover: [number, number] = [226, 226]) => ({
	musicTwoRowItemRenderer: {
		thumbnailRenderer: {
			musicThumbnailRenderer: {
				thumbnail: {
					thumbnails: [{ url: `https://yt3.googleusercontent.com/${id}`, width: cover[0], height: cover[1] }],
				},
			},
		},
		aspectRatio: "MUSIC_TWO_ROW_ITEM_THUMBNAIL_ASPECT_RATIO_SQUARE",
		title: {
			runs: [
				{
					text: title,
					navigationEndpoint: {
						browseEndpoint: {
							browseId: id,
							browseEndpointContextSupportedConfigs: {
								browseEndpointContextMusicConfig: { pageType: "MUSIC_PAGE_TYPE_PLAYLIST" },
							},
						},
					},
				},
			],
		},
		subtitle: { runs: [{ text: "Someone" }, { text: " • " }, { text: "12 songs" }] },
		navigationEndpoint: {
			browseEndpoint: {
				browseId: id,
				browseEndpointContextSupportedConfigs: {
					browseEndpointContextMusicConfig: { pageType: "MUSIC_PAGE_TYPE_PLAYLIST" },
				},
			},
		},
	},
});

/** The first tile of the playlists page: a button, with nothing to browse to. */
const newPlaylistTile = {
	musicTwoRowItemRenderer: {
		thumbnailRenderer: {
			musicThumbnailRenderer: {
				thumbnail: { thumbnails: [{ url: "https://www.gstatic.com/new.png", width: 226, height: 226 }] },
			},
		},
		title: { runs: [{ text: "New playlist" }] },
		navigationEndpoint: { createPlaylistEndpoint: { hack: true } },
	},
};

const nextPage = (token?: string) =>
	token ? { continuations: [{ nextContinuationData: { continuation: token, clickTrackingParams: "tracking" } }] } : {};

/** A library page as browsed: a sort menu, whose entries reload the list, over the grid. */
const libraryPage = (items: unknown[], token?: string) => ({
	contents: {
		singleColumnBrowseResultsRenderer: {
			tabs: [
				{
					tabRenderer: {
						selected: true,
						content: {
							sectionListRenderer: {
								header: {
									musicSideAlignedItemRenderer: {
										startItems: [
											{
												musicSortFilterButtonRenderer: {
													title: { runs: [{ text: "Recent activity" }] },
													menu: {
														musicMultiSelectMenuRenderer: {
															options: [
																{
																	musicMultiSelectMenuItemRenderer: {
																		title: { runs: [{ text: "A to Z" }] },
																		selectedCommand: {
																			commandExecutorCommand: {
																				commands: [
																					{
																						browseSectionListReloadEndpoint: {
																							continuation: {
																								reloadContinuationData: { continuation: "sort-reload" },
																							},
																						},
																					},
																				],
																			},
																		},
																	},
																},
															],
														},
													},
												},
											},
										],
									},
								},
								contents: [{ gridRenderer: { items, ...nextPage(token) } }],
							},
						},
					},
				},
			],
		},
	},
});

const laterPage = (items: unknown[], token?: string) => ({
	continuationContents: { gridContinuation: { items, ...nextPage(token) } },
});

const tiles = (from: number, to: number) =>
	Array.from({ length: to - from + 1 }, (_, index) => tile(`VLPL${from + index}`, `List ${from + index}`));

describe("a library longer than one page", () => {
	/** Answers a browse by the continuation it names, and the first page by its browse id. */
	const pages = (byKey: Record<string, unknown>) => {
		answer = ({ body }) => byKey[String(body.continuation ?? body.browseId)];
	};
	const asked = () => sent.map(({ body }) => body.continuation ?? body.browseId);

	async function walk(adapter: YouTubeAdapter, filter?: "playlists") {
		const read = [];
		let continuation: string | undefined;
		do {
			// oxlint-disable-next-line no-await-in-loop -- each page names the next one
			const page = await adapter.query({ type: "library", filter, continuation });
			read.push(page.items.map((item) => ("id" in item ? item.id : "")));
			continuation = page.continuation;
		} while (continuation && read.length < 10);
		return read;
	}

	it("walks the playlists to the end, in upstream order", async () => {
		pages({
			"FEmusic_liked_playlists": libraryPage([newPlaylistTile, tile("VLLM", "Liked Music"), ...tiles(1, 23)], "page-2"),
			"page-2": laterPage(tiles(24, 48), "page-3"),
			"page-3": laterPage(tiles(49, 60)),
		});
		const read = await walk(adapterFor(), "playlists");
		expect(read.map((page) => page.length)).toEqual([24, 25, 12]);
		expect(read.flat()).toEqual(["VLLM", ...Array.from({ length: 60 }, (_, index) => `VLPL${index + 1}`)]);
		expect(asked()).toEqual(["FEmusic_liked_playlists", "page-2", "page-3"]);
	});

	it("walks the landing the same way, through an empty last page", async () => {
		pages({
			"FEmusic_library_landing": libraryPage(tiles(1, 25), "page-2"),
			"page-2": laterPage(tiles(26, 33), "page-3"),
			"page-3": laterPage([]),
		});
		expect((await walk(adapterFor())).map((page) => page.length)).toEqual([25, 8, 0]);
	});

	it("does not take a sort order for a second page", async () => {
		pages({ FEmusic_liked_playlists: libraryPage(tiles(1, 3)) });
		const page = await adapterFor().query({ type: "library", filter: "playlists" });
		expect(page.items).toHaveLength(3);
		expect(page.continuation).toBeUndefined();
	});

	it("ends when a page points back at one already read", async () => {
		pages({
			"FEmusic_liked_playlists": libraryPage(tiles(1, 2), "page-2"),
			"page-2": laterPage(tiles(3, 4), "page-3"),
			"page-3": laterPage(tiles(5, 6), "page-2"),
		});
		expect(await walk(adapterFor(), "playlists")).toHaveLength(3);
		expect(asked()).toEqual(["FEmusic_liked_playlists", "page-2", "page-3"]);
	});

	it("answers the same token twice, never with the upstream one, and an unknown one with nothing", async () => {
		pages({
			"FEmusic_liked_playlists": libraryPage(tiles(1, 2), "page-2"),
			"page-2": laterPage(tiles(3, 4)),
		});
		const adapter = adapterFor();
		const { continuation } = await adapter.query({ type: "library", filter: "playlists" });
		expect(continuation).not.toBe("page-2");
		const again = () => adapter.query({ type: "library", filter: "playlists", continuation });
		expect(await again()).toEqual(await again());
		sent = [];
		expect(await adapter.query({ type: "library", continuation: "evicted" })).toEqual({ items: [] });
		expect(sent).toEqual([]);
	});

	it("lists a playlist with a square cover and leaves out one drawn as a video", async () => {
		pages({
			FEmusic_liked_playlists: libraryPage([
				tile("VLmixed", "Songs and videos"),
				tile("VLvideos", "Videos only", [400, 225]),
			]),
		});
		const { items } = await adapterFor().query({ type: "library", filter: "playlists" });
		expect(items.map((item) => ("title" in item ? item.title : ""))).toEqual(["Songs and videos"]);
	});
});

describe("a playlist's own cover", () => {
	const UPLOAD = "/playlist_image_upload/playlist_custom_thumbnail";
	const image = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]);
	const opened = (url: string) => new Response("", { headers: { "x-goog-upload-url": url } });
	/** The upload's two requests, then the edit that attaches what they answered. */
	const answers = (status: string, target = `https://music.youtube.com${UPLOAD}?upload_id=one`) => {
		answer = ({ path, headers }) => {
			if (path !== UPLOAD) return { status };
			return headers.get("x-goog-upload-command") === "start" ? opened(target) : { encryptedBlobId: "blob" };
		};
	};
	const set = (adapter = adapterFor()) => adapter.command({ type: "playlist-cover", playlistId: "VLPLone", image });

	it("uploads the image as the linked channel and attaches what the upload answered", async () => {
		answers("STATUS_SUCCEEDED");
		await set(adapterFor({ accountIndex: 1, pageId: BRAND }));
		expect(sent.map(({ path }) => path)).toEqual([UPLOAD, UPLOAD, "/browse/edit_playlist"]);
		for (const { headers } of sent.slice(0, 2)) {
			expect(headers.get("origin")).toBe("https://music.youtube.com");
			expect(headers.get("authorization")).toMatch(/^SAPISIDHASH \d+_[0-9a-f]{40}$/);
			expect(headers.get("x-goog-authuser")).toBe("1");
			expect(headers.get("x-goog-pageid")).toBe(BRAND);
		}
		expect(sent[2]?.body).toMatchObject({
			playlistId: "PLone",
			actions: [
				{ action: "ACTION_SET_CUSTOM_THUMBNAIL", addedCustomThumbnail: { playlistScottyEncryptedBlobId: "blob" } },
			],
		});
	});

	it("takes the cover off without uploading anything", async () => {
		answers("STATUS_SUCCEEDED");
		await adapterFor().command({ type: "playlist-cover", playlistId: "VLPLone" });
		expect(sent.map(({ body }) => body.actions)).toMatchObject([[{ action: "ACTION_REMOVE_CUSTOM_THUMBNAIL" }]]);
	});

	it("fails on an edit refused with a 200", async () => {
		answers("STATUS_FAILED");
		await expect(set()).rejects.toThrow("YouTube Music refused the cover");
	});

	it("sends the session nowhere else, whatever the upload names", async () => {
		answers("STATUS_SUCCEEDED", "https://example.test/upload?upload_id=one");
		await expect(set()).rejects.toThrow("The upload names no target");
		expect(sent).toHaveLength(1);
	});
});

describe("the queue left on another device", () => {
	const runs = (text: string) => ({ runs: [{ text }] });
	const row = (videoId: string, title: string, selected = false) => ({
		playlistPanelVideoRenderer: {
			title: runs(title),
			longBylineText: runs("Green Day"),
			lengthText: runs("3:02"),
			thumbnail: { thumbnails: [{ url: "https://lh3.googleusercontent.com/cover=w60-h60", width: 60, height: 60 }] },
			selected,
			videoId,
			navigationEndpoint: { watchEndpoint: { videoId } },
		},
	});
	/** A song with a music video, the way every row of a queue that has one arrives. */
	const pair = (song: string, video: string, title: string, selected = false) => ({
		playlistPanelVideoWrapperRenderer: {
			primaryRenderer: row(song, title, selected),
			counterpart: [{ counterpartRenderer: row(video, title, selected) }],
		},
	});
	const held = (
		contents: unknown[],
		{ videoId = "song2222222", crossDevice = true }: { videoId?: string; crossDevice?: boolean } = {}
	) => ({
		contents: {
			singleColumnMusicWatchNextResultsRenderer: {
				tabbedRenderer: {
					watchNextTabbedResultsRenderer: {
						tabs: [
							{
								tabRenderer: {
									content: {
										musicQueueRenderer: {
											content: { playlistPanelRenderer: { contents } },
											musicQueueConfig: {
												musicQueueRestorationInfo: {
													lastWatchTimestamp: { seconds: "1798893602", nanos: 48624000 },
													...(crossDevice && { isCrossDeviceQueue: true }),
													onQueueRestoredCommand: {
														miniplayerAnnouncementCommand: {
															miniPlayerBylineRenderer: {
																miniPlayerBylineRenderer: { text: runs("Dal tuo iPhone"), durationMs: "10000" },
															},
														},
													},
												},
											},
										},
									},
								},
							},
						],
					},
				},
			},
		},
		currentVideoEndpoint: { watchEndpoint: { videoId, startTimeSeconds: 29 } },
	});
	const rows = [
		pair("song1111111", "video111111", "American Idiot"),
		pair("song2222222", "video222222", "Holiday", true),
		row("song3333333", "Are We the Waiting"),
	];

	it("reads the label, the songs, the current one and where it was", async () => {
		answer = () => held(rows);
		const queue = await adapterFor().deviceQueue();
		expect(sent.at(-1)).toMatchObject({ path: "/next", body: { watchNextType: "WATCH_NEXT_TYPE_GET_QUEUE" } });
		expect(queue).toMatchObject({
			label: "Dal tuo iPhone",
			queueIndex: 1,
			positionSeconds: 29,
			startedAt: 1_798_893_602_000,
		});
		expect(queue?.queue.map((track) => track.id)).toEqual(["song1111111", "song2222222", "song3333333"]);
	});

	it("finds the song when the device plays its video", async () => {
		answer = () => held(rows, { videoId: "video222222" });
		expect((await adapterFor().deviceQueue())?.queueIndex).toBe(1);
	});

	it("offers nothing that is not another device's, is empty, or names no current row", async () => {
		answer = () => held(rows, { crossDevice: false });
		expect(await adapterFor().deviceQueue()).toBeUndefined();
		answer = () => held([]);
		expect(await adapterFor().deviceQueue()).toBeUndefined();
		answer = () => held([row("song3333333", "Are We the Waiting")]);
		expect(await adapterFor().deviceQueue()).toBeUndefined();
		answer = () => ({});
		expect(await adapterFor().deviceQueue()).toBeUndefined();
	});
});

describe("the page beside a song", () => {
	const text = (value: string, browseId?: string) => ({
		runs: [{ text: value, ...(browseId && { navigationEndpoint: { browseEndpoint: { browseId } } }) }],
	});
	const thumbnail = {
		musicThumbnailRenderer: {
			thumbnail: { thumbnails: [{ url: "https://lh3.googleusercontent.com/a=w120-h120", width: 120, height: 120 }] },
		},
	};
	const tabs = (...ids: string[]) => ({
		contents: {
			singleColumnMusicWatchNextResultsRenderer: {
				tabbedRenderer: {
					watchNextTabbedResultsRenderer: {
						tabs: ids.map((browseId) => ({
							tabRenderer: { title: "Tab", endpoint: { browseEndpoint: { browseId } } },
						})),
					},
				},
			},
		},
	});

	it("reads the page's id off the song's watch page and keeps its songs and artists", async () => {
		answer = ({ path }) =>
			path === "/next"
				? tabs("MPLYt_lyrics", "MPTRt_related")
				: {
						contents: {
							sectionListRenderer: {
								contents: [
									{
										musicCarouselShelfRenderer: {
											header: { musicCarouselShelfBasicHeaderRenderer: { title: text("Similar artists") } },
											contents: [
												{
													musicTwoRowItemRenderer: {
														title: text("Placebo", "UCplacebo"),
														subtitle: text("1M subscribers"),
														thumbnailRenderer: thumbnail,
														navigationEndpoint: {
															browseEndpoint: {
																browseId: "UCplacebo",
																browseEndpointContextSupportedConfigs: {
																	browseEndpointContextMusicConfig: { pageType: "MUSIC_PAGE_TYPE_ARTIST" },
																},
															},
														},
													},
												},
											],
										},
									},
								],
							},
						},
					};
		const related = await adapterFor().related("song");
		expect(related.artists.map(({ id, name }) => [id, name])).toEqual([["UCplacebo", "Placebo"]]);
		expect(related.songs).toEqual([]);
		expect(sent.map(({ path, body }) => [path, body.videoId ?? body.browseId])).toEqual([
			["/next", "song"],
			["/browse", "MPTRt_related"],
		]);
	});

	it("asks for nothing more when the song has none", async () => {
		answer = () => tabs("MPLYt_lyrics");
		expect(await adapterFor().related("song")).toEqual({ songs: [], artists: [] });
		expect(sent).toHaveLength(1);
	});
});
