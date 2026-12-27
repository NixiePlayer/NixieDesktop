import { useEffect, useSyncExternalStore } from "react";
import { toast } from "#/components/ui/toast";
import { queryMusic } from "#/lib/api";
import { messages } from "#/lib/i18n";
import type { MusicCommand, MusicEntity, Playlist } from "#/shared/contracts";
import { isAlbum, isArtist, isPlaylist, isPodcast } from "#/shared/entities";

/**
 * What the account holds, and the one place that says so. Same reason the ratings are a store: the
 * fact has several writers and several readers, and none of them owns the others. The navigation
 * rail lists the playlists, the "Save to playlist" submenu offers the same ones, and every menu that
 * offers to save a release or follow an artist has to name the state it is about to leave. Held in
 * component state, each of those only ever knew about its own click: saving from a card told the
 * card and nothing else, and the menu went on offering to save what was already saved.
 *
 * Nothing here asks upstream whether a release is held. No shelf, search or page response states it,
 * and asking per entity would cost a request per row. What is known for free is what the library
 * pages already listed and what was saved this session, so a label is right about everything the
 * reader has seen and offers the save otherwise, which is where it started.
 */
const held = new Set<string>();
/** What the rail lists: `listed` as upstream orders it, under every edit made here since. */
let playlists: Playlist[] = [];
let listed: Playlist[] = [];
let added: Playlist[] = [];
const edited = new Map<string, Partial<Playlist>>();
const removed = new Set<string>();
/** Saves and follows made this session, which a page read before them would otherwise take back. */
const toggled = new Set<string>();
/** The walk in progress or done. A walk that is no longer this one lands nothing. */
let walk: symbol | undefined;
/** Counts account changes, so a rail that stays mounted through one reads the new account's list. */
let account = 0;
const listeners = new Set<() => void>();

const emit = () => listeners.forEach((listener) => listener());

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => void listeners.delete(listener);
}

/** Whatever a library page listed is held by definition, which is the only free read of it. */
export function markHeld(items: MusicEntity[]) {
	const before = held.size;
	for (const item of items) if (isAlbum(item) || isArtist(item) || isPlaylist(item)) held.add(item.id);
	if (held.size !== before) emit();
}

/**
 * The edits are kept apart from the rows rather than written into them, because upstream's list lands a
 * page at a time: a playlist renamed or deleted before its page arrives has to stay that way.
 */
function arrange() {
	const own = new Set(added.map((playlist) => playlist.id));
	const rows = listed.filter((playlist) => !own.has(playlist.id) && !removed.has(playlist.id));
	// A new playlist leads the list the way upstream lists it: below the pinned ones, above the rest.
	const at = rows.filter((playlist) => playlist.pinned).length;
	playlists = [...rows.slice(0, at), ...added, ...rows.slice(at)].map((playlist) => {
		const edit = edited.get(playlist.id);
		return edit ? { ...playlist, ...edit } : playlist;
	});
	emit();
}

/**
 * Every playlist the account holds, read once per session and edited in place after that. Not the
 * library landing, which mixes them with everything else held. Each page is on the rail as it lands.
 */
export async function readPlaylists() {
	if (walk) return;
	const current = (walk = Symbol("playlists"));
	try {
		let continuation: string | undefined;
		do {
			const page = await queryMusic({ type: "library", filter: "playlists", continuation });
			// Signed out or switched while the page was on the wire: these are another account's.
			if (walk !== current) return;
			const known = new Set(listed.map((playlist) => playlist.id));
			// A saved show is listed beside the playlists, and it is nowhere to put a song.
			const more: Playlist[] = page.items.filter(isPlaylist).filter((item) => !known.has(item.id) && !isPodcast(item));
			listed = [...listed, ...more];
			markHeld(more.filter((item) => !removed.has(item.id) && !toggled.has(item.id)));
			arrange();
			continuation = page.continuation;
		} while (continuation);
	} catch {
		// What was read stays listed. Asked for again from the start on the next mount.
		if (walk === current) walk = undefined;
	}
}

export const listPlaylists = (): Playlist[] => playlists;

/** The rail's list and the submenu's, which are the same list. */
export function usePlaylists(): Playlist[] {
	const current = useSyncExternalStore(subscribe, () => account);
	useEffect(() => void readPlaylists(), [current]);
	return useSyncExternalStore(subscribe, listPlaylists);
}

/** Whether the library holds this release, playlist or artist, as far as anything here knows. */
export const isHeld = (id: string): boolean => held.has(id);
export const useHeld = (id: string): boolean => useSyncExternalStore(subscribe, () => isHeld(id));

/**
 * Optimistic and rolled back the way a rating is: the label is the only thing the reader can see, so
 * a silent failure would leave it lying about what the account holds. Answers whether it landed, for
 * a caller that has a page cache to invalidate.
 */
async function toggle(id: string, next: boolean, command: MusicCommand, failure: string): Promise<boolean> {
	toggled.add(id);
	if (next) held.add(id);
	else held.delete(id);
	emit();
	try {
		await window.nixie?.music.command(command);
		return true;
	} catch {
		if (next) held.delete(id);
		else held.add(id);
		emit();
		toast.add({ title: failure, description: messages().shell.libraryRefused, type: "error" });
		return false;
	}
}

export const saveToLibrary = (id: string, saved: boolean) =>
	toggle(
		id,
		saved,
		{ type: "library-save", id, saved },
		saved ? messages().shell.notSaved : messages().shell.notRemoved
	);

/** Following an artist is the same fact behind another endpoint, so it reads out of the same store. */
export const setSubscribed = (artistId: string, subscribed: boolean) =>
	toggle(artistId, subscribed, { type: "subscribe", artistId, subscribed }, messages().shell.subscriptionNotUpdated);

export function addPlaylist(playlist: Playlist) {
	added = [playlist, ...added];
	held.add(playlist.id);
	arrange();
}

/** An edit saved on the playlist page, so the rail stops naming it the way it was named before. */
export function updatePlaylist(id: string, patch: Partial<Playlist>) {
	edited.set(id, { ...edited.get(id), ...patch });
	arrange();
}

export function removePlaylist(id: string) {
	removed.add(id);
	added = added.filter((playlist) => playlist.id !== id);
	held.delete(id);
	arrange();
}

/** Another account holds other things, so none of this survives a sign-in change. */
export function resetLibrary() {
	held.clear();
	listed = [];
	added = [];
	edited.clear();
	removed.clear();
	toggled.clear();
	walk = undefined;
	account += 1;
	arrange();
}
