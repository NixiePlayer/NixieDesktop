import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { HomeDiscoveries, HomeEdition } from "../src/shared/contracts";
import type { Shelf, Used } from "../src/shared/home-edition";

/** An edition as main holds it, with the discoveries that had no room on its pages. */
export interface StoredEdition extends Omit<HomeEdition, "id" | "startsAt"> {
	/** The slot it is on show for. A prepared one has none yet. */
	startsAt?: number;
	composedAt: number;
	/** For the next edition to mix in with what it finds. */
	spare: HomeDiscoveries[];
	/** A source failed or ran out of time, so a whole edition replaces this one as soon as there is one. */
	partial?: boolean;
}

export interface HomeFile {
	version: 3;
	/** The account, channel and session settings this was composed for. */
	key: string;
	current?: StoredEdition;
	next?: StoredEdition;
	/** When each artist was last suggested, and last started from. */
	shown: Used;
	seeds: Used;
	/** The newest records of the artists the account plays, filled a few artists a day. */
	shelf: Shelf;
	/** When each record was last put in an edition, by its id. */
	offered: Used;
	/** How many editions were composed, which is what moves the personal mixes on. */
	turn: number;
}

/**
 * Home's editions on disk, apart from `state.json`: that file is written whole by the renderer, and
 * nothing in this one is the renderer's. All of it can be fetched again, so a file that does not read
 * is dropped rather than kept aside.
 */
export class HomeStore {
	readonly #path: string;
	/** Writes and the clear queue on this, so a clear is never overtaken by a write that began before it. */
	#writing: Promise<void> = Promise.resolve();

	constructor(userDataPath: string) {
		this.#path = join(userDataPath, "home.json");
	}

	async load(): Promise<HomeFile | undefined> {
		try {
			const value = JSON.parse(await readFile(this.#path, "utf8")) as Partial<HomeFile> | null;
			if (value?.version !== 3 || typeof value.key !== "string") return;
			if (!value.shown || !value.seeds || !value.shelf || !value.offered) return;
			return value as HomeFile;
		} catch {
			return;
		}
	}

	save(file: HomeFile): Promise<void> {
		const data = JSON.stringify(file);
		return this.#queue(async () => {
			await mkdir(dirname(this.#path), { recursive: true });
			await writeFile(`${this.#path}.tmp`, data, { mode: 0o600 });
			await rename(`${this.#path}.tmp`, this.#path);
		});
	}

	clear(): Promise<void> {
		return this.#queue(() => rm(this.#path, { force: true }));
	}

	#queue(work: () => Promise<void>): Promise<void> {
		const done = this.#writing.then(work);
		this.#writing = done.catch(() => undefined);
		return done;
	}
}
