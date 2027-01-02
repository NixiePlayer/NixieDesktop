import type { Album, HomeEdition, MusicEntity, MusicQuery, Page } from "../src/shared/contracts";
import { isAlbum, toTracks } from "../src/shared/entities";
import {
	arrangeMixes,
	artistKey,
	artistsOf,
	DISCOVERY_REST_MS,
	discoveryKeys,
	discoverySets,
	editionStart,
	latestReleases,
	nearTo,
	newestRecords,
	pickReleaseArtists,
	pickSeeds,
	titleKey,
	unfold,
	type PlayedArtist,
	type Related,
	type Used,
} from "../src/shared/home-edition";
import type { HomeFile, HomeStore, StoredEdition } from "./home-store";

/** What the composer reads upstream through, which is the adapter in the app. */
export interface HomeSources {
	query(request: MusicQuery): Promise<Page<MusicEntity>>;
	related(trackId: string): Promise<Related>;
	releases(artist: Pick<PlayedArtist, "id" | "name">): Promise<Album[]>;
}

/** How long a reader looking at a skeleton waits for a source before the page goes on without it. */
const PATIENCE_MS = 6000;
/** The same for an edition nobody is waiting for. */
const PREPARE_PATIENCE_MS = 30_000;
/** Out of the way of everything else a page asks for when it opens. */
const PREPARE_DELAY_MS = 5000;
const AT_ONCE = 4;
/** A prepared edition older than this was made for another week's listening. */
const PREPARED_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/** Forgotten after this, which keeps the file from growing with every artist ever played. */
const USED_MAX_AGE_MS = 60 * 24 * 60 * 60_000;
const SHORTCUTS = 8;
/** The sets found beyond these are for the next edition, which then has less to ask for. */
const DISCOVERY_PAGES = 3;
const COVERS = 5;

const LIBRARY = "FEmusic_library_landing";

/** Runs at most `AT_ONCE` of its tasks at a time, in the order they came. */
function queueOf(limit: number) {
	let running = 0;
	const waiting: (() => void)[] = [];
	return async <T>(task: () => Promise<T>): Promise<T> => {
		if (running >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
		else running += 1;
		try {
			return await task();
		} finally {
			// The place is handed over rather than freed, so a caller arriving now cannot take it first.
			const next = waiting.shift();
			if (next) next();
			else running -= 1;
		}
	};
}

const since = (used: Used, oldest: number): Used =>
	Object.fromEntries(Object.entries(used).filter(([, at]) => at >= oldest));

const mark = (used: Used, keys: string[], now: number) => {
	for (const key of keys) used[key] = now;
};

/** A medley is known by each of its songs. */
const titleKeys = (title: string) => [titleKey(title), ...title.split(" / ").map(titleKey)];

/**
 * Composes the editions of Home and keeps two of them: the one on show, and the next one, prepared
 * while this one is being read. So a new edition never makes anybody wait for it, and the first thing a
 * morning's launch shows was fetched the evening before.
 */
export class HomeComposer {
	readonly #store: HomeStore;
	readonly #sources: HomeSources;
	readonly #key: () => Promise<string>;
	readonly #log: (step: string, error: unknown) => void;
	readonly #now: () => number;
	readonly #random: () => number;
	#file?: HomeFile;
	/** Requests are answered one at a time: two readers of one page must not compose it twice. */
	#turn: Promise<unknown> = Promise.resolve();
	#timer?: ReturnType<typeof setTimeout>;
	#preparing = false;
	/** Moved by `reset`, so whatever was being fetched for the old session is dropped when it lands. */
	#generation = 0;

	constructor(options: {
		store: HomeStore;
		sources: HomeSources;
		key: () => Promise<string>;
		log: (step: string, error: unknown) => void;
		now?: () => number;
		random?: () => number;
	}) {
		this.#store = options.store;
		this.#sources = options.sources;
		this.#key = options.key;
		this.#log = options.log;
		this.#now = options.now ?? Date.now;
		this.#random = options.random ?? Math.random;
	}

	/** The edition of the slot this is asked in, or undefined when nothing could be composed. */
	edition(): Promise<HomeEdition | undefined> {
		return this.#inTurn(async () => {
			const generation = this.#generation;
			const file = await this.#open();
			// Read for a session that ended meanwhile, and what it holds is that one's.
			if (generation !== this.#generation) return;
			const slot = editionStart(this.#now());
			const { current, next } = file;
			const ready = next && this.#now() - next.composedAt < PREPARED_MAX_AGE_MS ? next : undefined;
			// Compared for equality and not for age: a clock set back must not hold an edition for days.
			if (current?.startsAt !== slot || (current.partial && ready && !ready.partial)) {
				const fresh = ready ?? (await this.#compose(file, PATIENCE_MS));
				if (generation !== this.#generation) return;
				if (fresh) {
					file.current = { ...fresh, startsAt: slot };
					file.next = undefined;
					this.#seen(file, 0);
					await this.#save(file);
				}
			}
			this.#prepareSoon();
			// With nothing new to show, which is mostly no network, the last edition is still a page.
			return file.current && this.#view(file.current);
		});
	}

	/** Remembers who is on a page of discoveries the reader turned to. */
	discoveriesSeen(page: number): Promise<void> {
		return this.#inTurn(async () => {
			const file = await this.#open();
			if (!file.current?.discoveries[page]) return;
			this.#seen(file, page);
			await this.#save(file);
		});
	}

	/** Forgets everything, in memory and on disk. For a sign-out, or another account. */
	async reset() {
		this.#generation += 1;
		clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#file = undefined;
		await this.#store.clear();
	}

	/** Stops the preparation that is waiting, without forgetting anything. */
	stop() {
		clearTimeout(this.#timer);
		this.#timer = undefined;
	}

	#inTurn<T>(work: () => Promise<T>): Promise<T> {
		const done = this.#turn.then(work);
		this.#turn = done.catch(() => undefined);
		return done;
	}

	async #open(): Promise<HomeFile> {
		const generation = this.#generation;
		const key = await this.#key();
		const file = this.#file ?? (await this.#store.load());
		const opened =
			file?.key === key ? file : { version: 3 as const, key, shown: {}, seeds: {}, shelf: {}, offered: {}, turn: 0 };
		if (generation === this.#generation) this.#file = opened;
		return opened;
	}

	async #save(file: HomeFile) {
		const now = this.#now();
		file.shown = since(file.shown, now - DISCOVERY_REST_MS);
		file.seeds = since(file.seeds, now - USED_MAX_AGE_MS);
		file.offered = since(file.offered, now - USED_MAX_AGE_MS);
		file.shelf = Object.fromEntries(Object.entries(file.shelf).filter(([, { at }]) => at >= now - USED_MAX_AGE_MS));
		// A file of a session that has ended since would bring its listening back to disk.
		if (file !== this.#file) return;
		await this.#store.save(file).catch((error: unknown) => this.#log("home edition save", error));
	}

	#seen(file: HomeFile, page: number) {
		const set = file.current?.discoveries[page];
		if (set) mark(file.shown, discoveryKeys(set), this.#now());
	}

	#view({ composedAt, startsAt, shortcuts, mixes, releases, discoveries }: StoredEdition): HomeEdition {
		return {
			id: composedAt,
			startsAt: startsAt ?? editionStart(this.#now()),
			shortcuts,
			mixes,
			releases,
			discoveries,
		};
	}

	#prepareSoon() {
		if (this.#timer || this.#preparing || this.#file?.next) return;
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			void this.#prepare();
		}, PREPARE_DELAY_MS);
		this.#timer.unref?.();
	}

	/** Outside the turn: it runs for seconds, and nobody opening Home has to wait for it. */
	async #prepare() {
		const file = this.#file;
		if (!file || file.next || this.#preparing) return;
		this.#preparing = true;
		try {
			const next = await this.#compose(file, PREPARE_PATIENCE_MS);
			if (!next || file !== this.#file || file.next) return;
			file.next = next;
			await this.#save(file);
		} finally {
			this.#preparing = false;
		}
	}

	async #compose(file: HomeFile, patience: number): Promise<StoredEdition | undefined> {
		const inQueue = queueOf(AT_ONCE);
		const now = this.#now();
		let partial = false;
		let over = false;
		let answered = false;
		let expire = () => {};
		const expired = new Promise<undefined>((resolve) => {
			const timer = setTimeout(() => {
				partial = over = true;
				resolve(undefined);
			}, patience);
			expire = () => clearTimeout(timer);
		});
		/** A source's answer, or undefined when it failed or is out of time. */
		const ask = <T>(task: () => Promise<T>): Promise<T | undefined> =>
			Promise.race([
				// One still waiting for its place when time runs out is never sent.
				inQueue(async () => {
					if (over) return;
					const answer = await task();
					answered = true;
					return answer;
				}).catch((error: unknown) => {
					partial = true;
					this.#log("home edition source", error);
					return undefined;
				}),
				expired,
			]);
		const query = (request: MusicQuery) => ask(() => this.#sources.query(request));
		const spare = file.current?.spare ?? [];

		try {
			const mixesPage = query({ type: "explore", browseId: "FEmusic_mixed_for_you" });
			const feed = query({ type: "home" });
			const played = query({ type: "explore", browseId: "FEmusic_history" });
			const liked = query({ type: "playlist", id: "VLLM" });

			const shortcuts = feed.then(async (page) => {
				const shelf = page?.sections?.find((section) => section.more?.browseId === LIBRARY)?.items;
				return (shelf ?? (await query({ type: "library" }))?.items ?? []).slice(0, SHORTCUTS);
			});

			const mixes = mixesPage.then(async (page) => {
				const arranged = arrangeMixes(page?.items ?? [], file.turn);
				const lead = arranged?.supermixes[0];
				if (!arranged || !lead) return;
				const supermix = await query({ type: "playlist", id: lead.playlist.id });
				const covers = new Set(toTracks(supermix?.items ?? []).flatMap(({ artworkUrl }) => artworkUrl ?? []));
				return { ...arranged, covers: [...covers].slice(0, COVERS) };
			});

			const listened = Promise.all([played, liked, shortcuts]).then(([history, likes, held]) => {
				const sections = history?.explore?.sections.flatMap((section) =>
					section.type === "media" ? section.items : []
				);
				// The history first: its order is how recently something was played.
				const tracks = [...toTracks(sections ?? history?.items ?? []), ...toTracks(likes?.items ?? [])];
				const names = [...tracks, ...held.filter(isAlbum)].flatMap(({ artists }) => artists.map(({ name }) => name));
				const followed = held.flatMap((item) => ("name" in item ? [item.name] : []));
				return {
					artists: artistsOf(tracks),
					// Without the history nothing tells what is new, and a favourite offered as a discovery is
					// worse than no discoveries.
					known: history && {
						artists: new Set([...names, ...followed].map(artistKey)),
						titles: new Set(tracks.flatMap(({ title }) => titleKeys(title))),
					},
				};
			});

			const sets = listened.then(async ({ artists, known }) => {
				// What was left over has been held against the history once already.
				if (!known) return spare;
				const seeds = pickSeeds(artists, file.seeds, spare.length > 0, this.#random);
				const related = await Promise.all(
					seeds.map(async ({ artist, track }) => {
						const answer = await ask(() => this.#sources.related(track.id));
						// Only one that answered is spent: the rest are tried again for the next edition.
						if (answer) mark(file.seeds, [artist.key], now);
						return answer ? [nearTo(artist.name, answer)] : [];
					})
				);
				// What the edition on show still holds is not spent, but the next one should not open on it.
				const resting = { ...file.shown };
				if (file.current) mark(resting, file.current.discoveries.flatMap(discoveryKeys), now);
				return discoverySets([...related.flat(), unfold(spare)], known, resting, now);
			});

			const releases = listened.then(async ({ artists }) => {
				await Promise.all(
					pickReleaseArtists(artists, file.shelf, now).map(async (artist) => {
						const albums = await ask(() => this.#sources.releases(artist));
						if (albums) file.shelf[artist.key] = { at: now, records: newestRecords(albums) };
					})
				);
				return latestReleases(file.shelf, file.offered, now);
			});

			const edition = {
				shortcuts: await shortcuts,
				mixes: await mixes,
				discoveries: (await sets).slice(0, DISCOVERY_PAGES),
				spare: (await sets).slice(DISCOVERY_PAGES),
				releases: await releases,
			};
			// The shortcuts alone are not an edition: upstream's own feed opens on that very shelf.
			// Nor is what was left over, when nothing answered: the whole edition before this one is better.
			if (!answered || (!edition.mixes && !edition.discoveries.length && !edition.releases.length)) {
				return;
			}
			mark(
				file.offered,
				edition.releases.map(({ id }) => id),
				now
			);
			file.turn += 1;
			return { ...edition, composedAt: now, partial };
		} finally {
			expire();
		}
	}
}
