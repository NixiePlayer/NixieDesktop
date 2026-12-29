import { createFileRoute, Link } from "@tanstack/react-router";
import { Link2, MoveDown, MoveUp, Play, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { EntityMenu } from "#/components/entity-menu";
import { DetailHeader, DetailSkeleton, TrackList } from "#/components/media";
import { EditPlaylistDialog, PrivacyLabel } from "#/components/playlist-dialog";
import { Button } from "#/components/ui/button";
import { DropdownMenuItem } from "#/components/ui/dropdown-menu";
import { Input } from "#/components/ui/input";
import { Skeleton } from "#/components/ui/skeleton";
import { toast } from "#/components/ui/toast";
import { queryMusic } from "#/lib/api";
import { formatTotalDuration } from "#/lib/format";
import { useMessages } from "#/lib/i18n";
import { invalidatePages } from "#/lib/invalidate";
import { updatePlaylist } from "#/lib/library";
import type { PlaylistCover } from "#/lib/playlist-cover";
import { usePlayer } from "#/player";
import type { MusicCommand, MusicEntity, Playlist, PlaylistItem } from "#/shared/contracts";
import { autoPlaylist, isPlaylist, isPlaylistItem, isTrack } from "#/shared/entities";

/** YouTube Music's own cap on a playlist, and what stops a list that keeps answering with more. */
const MAX_ROWS = 5000;

/**
 * Rows the settled walks resolved to, by walk. A page opened again from the router's cache has to
 * draw its whole list on the first frame, or scroll restoration lands inside the first hundred rows.
 */
const settled = new WeakMap<Promise<PlaylistItem[]>, PlaylistItem[]>();

export const Route = createFileRoute("/playlist/$id")({
	validateSearch: (search) => ({ find: search.find === true || undefined }),
	// Upstream answers a hundred rows at a time. The first page paints now and the walk through the
	// rest is left unawaited, so it is cached with the page: its continuation is spent once, in main.
	loader: async ({ params }) => {
		const page = await queryMusic({ type: "playlist", id: params.id });
		const rest = restOf(params.id, page.continuation);
		void rest.then((rows) => settled.set(rest, rows));
		return { ...page, rest };
	},
	pendingComponent: DetailSkeleton,
	component: PlaylistPage,
});

/**
 * Every row after the first page. Never rejects: a page that fails ends the list where it got to,
 * since a loader's promise that rejects takes the whole shell down with it.
 */
async function restOf(id: string, continuation: string | undefined) {
	const rows: PlaylistItem[] = [];
	let next = continuation;
	while (next && rows.length < MAX_ROWS) {
		const page = await queryMusic({ type: "playlist", id, continuation: next }).catch(() => undefined);
		rows.push(...toRows(page?.items ?? []));
		next = page?.continuation;
	}
	return rows;
}

// Rows may arrive either already wrapped as playlist items or as bare tracks.
function toRows(items: MusicEntity[]): PlaylistItem[] {
	return items.flatMap((item) => {
		if (isPlaylistItem(item)) return [item];
		// No row id, and none can be invented: the video id addresses the song and the endpoint
		// refuses it, so such a row lists and plays and offers neither reordering nor removal.
		if (isTrack(item)) return [{ track: item }];
		return [];
	});
}

function PlaylistPage() {
	const { id } = Route.useParams();
	const { find } = Route.useSearch();
	const { items: page, rest } = Route.useLoaderData();
	const engine = usePlayer();
	const m = useMessages();
	const [filter, setFilter] = useState("");

	const rows = useMemo(() => toRows(page), [page]);
	const [items, setItems] = useState<PlaylistItem[]>(() => [...rows, ...(settled.get(rest) ?? [])]);
	// The walk whose rows are in `items`, if it is done. Until it is, the list is not the whole list.
	const [merged, setMerged] = useState(settled.has(rest) ? rest : undefined);
	const [loaded, setLoaded] = useState(rows);
	// The list is edited optimistically here, so it is state and not the loader's rows. It still has to
	// follow a refetch: saving a song to the playlist that is open invalidates this page, and the
	// answer is the list as it now stands, where this copy is the list as it was opened.
	if (loaded !== rows) {
		setLoaded(rows);
		setItems([...rows, ...(settled.get(rest) ?? [])]);
		setMerged(settled.has(rest) ? rest : undefined);
	}
	useEffect(() => {
		if (merged === rest) return;
		let current = true;
		void rest.then((more) => {
			if (!current) return;
			setItems((shown) => [...shown, ...more]);
			setMerged(rest);
		});
		return () => {
			current = false;
		};
	}, [merged, rest]);
	const complete = merged === rest;
	// By id, never "the first playlist on the page": the shelves under a playlist carry related ones.
	const header = page.find((item): item is Playlist => isPlaylist(item) && item.id === id);
	const [title, setTitle] = useState(header?.title ?? m.common.playlist);
	const [description, setDescription] = useState(header?.description ?? "");
	// Undefined for a playlist the account does not own, which is also the one it cannot edit.
	const [privacy, setPrivacy] = useState(header?.privacy);
	const [cover, setCover] = useState(header?.artworkUrl);
	// Liked music and episodes for later: upstream draws no cover for either and names nobody behind them.
	const auto = autoPlaylist(id, m);
	// Nobody edits an auto playlist, so its words are the dictionary's rather than the English ones the
	// adapter stamped into the header, and they follow the language.
	const shownTitle = auto?.title ?? title;
	const shownDescription = auto ? (auto.description ?? "") : description;
	// A podcast show opens here too, since it lists and plays exactly like a playlist.
	const show = id.startsWith("MPSP");

	const tracks = items.map((item) => item.track);
	const visibleTracks =
		find && filter
			? tracks.filter((track) =>
					[track.title, ...track.artists.map((artist) => artist.name)]
						.join(" ")
						.toLowerCase()
						.includes(filter.toLowerCase())
				)
			: tracks;
	const context = { type: "playlist" as const, id, title: shownTitle };
	const totalSeconds = tracks.reduce((total, track) => total + track.durationSeconds, 0);
	// The playlist as everyone else reaches it. A browse id carries a `VL` (or a show's `MPSP`) the
	// public URL does not.
	const shareUrl = `https://music.youtube.com/playlist?list=${id.replace(/^(VL|MPSP)/, "")}`;

	// This page's own cached copy is dropped on the way out rather than refetched in place: upstream can
	// apply an edit a beat late, and a refetch answered before it lands would put the old order back
	// under the reader, over the optimistic rows. Leaving is late enough, and the next visit loads fresh.
	const edited = useRef(false);
	const left = useRef(false);
	useEffect(() => {
		left.current = false;
		return () => {
			left.current = true;
			if (edited.current) void invalidatePages({ routeId: "/playlist/$id", id });
		};
	}, [id]);

	const mutate = async (next: PlaylistItem[], command: MusicCommand) => {
		const previous = items;
		setItems(next);
		try {
			await window.nixie?.music.command(command);
			toast.add({ title: m.menu.playlistUpdated, description: m.menu.changeLanded, type: "success" });
			// Outside the try would also run after a rollback.
			edited.current = true;
			void invalidatePages({ routeId: "/library" });
		} catch {
			setItems(previous);
			toast.add({ title: m.menu.changeRolledBack, description: m.menu.updateRejected, type: "error" });
		}
	};

	const drawCover = (artworkUrl: string | undefined) => {
		setCover(artworkUrl);
		// The rail draws it too.
		updatePlaylist(id, { artworkUrl });
	};

	const saveCover = async (next: PlaylistCover | null) => {
		try {
			await window.nixie?.music.command({ type: "playlist-cover", playlistId: id, image: next?.image });
		} catch {
			drawCover(cover);
			toast.add({ title: m.menu.changeRolledBack, description: m.menu.coverRejected, type: "error" });
			return;
		}
		edited.current = true;
		// An upload takes seconds, so the page may have been left with the old cover still in its copy.
		if (left.current) void invalidatePages({ routeId: "/playlist/$id", id });
		void invalidatePages({ routeId: "/library" });
		if (next) return;
		// Only upstream knows the picture it draws in place of the one taken off.
		const fresh = await queryMusic({ type: "playlist", id }).catch(() => undefined);
		drawCover(fresh?.items.find((item): item is Playlist => isPlaylist(item) && item.id === id)?.artworkUrl);
	};

	const move = (index: number, offset: -1 | 1) => {
		const target = index + offset;
		if (!items[target]) return;
		const next = [...items];
		const [item] = next.splice(index, 1);
		if (!item?.itemId) return;
		next.splice(target, 0, item);
		// The last row has no successor to land before, so a move onto it names the row it lands after.
		const beforeItemId = next[target + 1]?.itemId;
		const afterItemId = beforeItemId ? undefined : next[target - 1]?.itemId;
		if (!beforeItemId && !afterItemId) return;
		void mutate(next, { type: "playlist-reorder", playlistId: id, itemId: item.itemId, beforeItemId, afterItemId });
	};

	return (
		<div>
			<DetailHeader
				kind={show ? m.common.podcast : m.common.playlist}
				title={shownTitle}
				meta={
					<span className="flex items-center gap-2">
						{/* Only a playlist the account owns states one, and it is the whole answer to who else
						    can open the link beside it. */}
						{privacy && <PrivacyLabel privacy={privacy} />}
						<span>
							{[
								auto?.author ?? header?.author,
								shownDescription,
								show || (tracks.length && tracks.every((track) => track.episode))
									? m.common.episodeCount(items.length)
									: m.common.trackCount(items.length),
								totalSeconds > 0 && formatTotalDuration(totalSeconds, m),
							]
								.filter(Boolean)
								.join(" · ")}
						</span>
					</span>
				}
				artworkUrl={auto?.artworkUrl ?? cover ?? tracks[0]?.artworkUrl}
				actions={
					<>
						<Button disabled={!tracks[0]} onClick={() => tracks[0] && void engine.play(tracks[0], tracks, context)}>
							<Play data-icon="inline-start" fill="currentColor" />
							{m.common.play}
						</Button>
						{/* A private playlist opens for nobody else, and upstream offers no share for one either. */}
						{privacy !== "private" && (
							<Button
								variant="outline"
								onClick={() =>
									void navigator.clipboard
										.writeText(shareUrl)
										.then(() => toast.add({ title: m.common.linkCopied, description: shareUrl, type: "success" }))
										.catch(() => toast.add({ title: m.menu.couldNotCopyLink, type: "error" }))
								}
							>
								<Link2 data-icon="inline-start" />
								{m.common.copyLink}
							</Button>
						)}
						{/* Editable is exactly what the account owns, and the privacy is how upstream says so:
						    it states one only to the owner, and the owner is the only one it accepts an edit
						    from. Offering the dialog for anyone else's playlist promised a change upstream
						    answers with a 400. Auto-generated metadata is nobody's to edit either. */}
						{!auto && privacy && (
							<EditPlaylistDialog
								title={title}
								description={description}
								artworkUrl={cover ?? tracks[0]?.artworkUrl}
								privacy={privacy}
								onSave={(nextTitle, nextDescription, nextPrivacy, nextCover) => {
									const previous = { title, description, privacy };
									setTitle(nextTitle);
									setDescription(nextDescription);
									setPrivacy(nextPrivacy);
									if (nextCover) drawCover(nextCover.preview);
									// The navigation rail names it too, and reads that name out of the store.
									updatePlaylist(id, { title: nextTitle, description: nextDescription, privacy: nextPrivacy });
									void window.nixie?.music
										.command({
											type: "playlist-update",
											playlistId: id,
											title: nextTitle,
											description: nextDescription,
											privacy: nextPrivacy,
										})
										.then(
											// After the write lands, never beside it: a refetch racing it answers the old name.
											() => {
												edited.current = true;
												void invalidatePages({ routeId: "/library" });
											},
											() => {
												setTitle(previous.title);
												setDescription(previous.description);
												setPrivacy(previous.privacy);
												updatePlaylist(id, previous);
												toast.add({
													title: m.menu.changeRolledBack,
													description: m.menu.editRejected,
													type: "error",
												});
											}
										)
										// One edit after the other, since both rewrite the same playlist upstream.
										.then(() => (nextCover === undefined ? undefined : saveCover(nextCover)));
								}}
							/>
						)}
						{header && <EntityMenu item={{ ...header, title: shownTitle, description: shownDescription, privacy }} />}
					</>
				}
			/>
			{find && (
				<div className="mb-4 flex items-center gap-2">
					<Input
						autoFocus
						value={filter}
						onChange={(event) => setFilter(event.target.value)}
						placeholder={m.menu.findInPlaylist}
						aria-label={m.menu.findInPlaylist}
					/>
					<Button
						variant="ghost"
						size="icon-sm"
						aria-label={m.menu.closePlaylistSearch}
						nativeButton={false}
						render={<Link to="/playlist/$id" params={{ id }} search={{ find: undefined }} />}
					>
						<X />
					</Button>
				</div>
			)}
			<TrackList
				tracks={visibleTracks}
				context={context}
				headers
				renderAction={(visibleIndex) => {
					const visibleTrack = visibleTracks[visibleIndex];
					const index = items.findIndex((item) => item.track === visibleTrack);
					const item = items[index];
					// All three commands address the row rather than the song in it, and upstream states a
					// row's own id only for a playlist this account can edit. Without one there is nothing
					// to offer here: the video id names the song, and this endpoint refuses it.
					// A show is the same: the edit endpoint is addressed by a playlist id, never by `MPSP`.
					// Nor while the rest of the list is on its way: an edit rolled back after it lands would
					// put back a list without it.
					if (show || !complete || !item?.itemId) return null;
					const itemId = item.itemId;
					return (
						<>
							<DropdownMenuItem disabled={index <= 0} onClick={() => move(index, -1)}>
								<MoveUp />
								{m.menu.moveUp}
							</DropdownMenuItem>
							<DropdownMenuItem disabled={index === items.length - 1} onClick={() => move(index, 1)}>
								<MoveDown />
								{m.menu.moveDown}
							</DropdownMenuItem>
							<DropdownMenuItem
								variant="destructive"
								onClick={() =>
									void mutate(
										items.filter((candidate) => candidate.itemId !== itemId),
										{
											type: "playlist-remove",
											playlistId: id,
											itemIds: [itemId],
										}
									)
								}
							>
								<Trash2 />
								{m.menu.removeFromPlaylist}
							</DropdownMenuItem>
						</>
					);
				}}
			/>
			{!complete && (
				<div className="mt-1 flex flex-col gap-1">
					{Array.from({ length: 3 }, (_, index) => (
						<Skeleton key={index} className="h-14 rounded-md" />
					))}
				</div>
			)}
		</div>
	);
}
