import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { MediaGrid, PageTitle } from "#/components/media";
import { Skeleton } from "#/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "#/components/ui/tabs";
import { queryMusic } from "#/lib/api";
import { useMessages } from "#/lib/i18n";
import { markHeld } from "#/lib/library";
import type { MusicEntity, Page } from "#/shared/contracts";
import { entityKey, isAlbum, isArtist, isPlaylist, isPodcast, isTrack } from "#/shared/entities";
import type { Messages } from "#/shared/i18n";

// The labels are functions of the dictionary rather than strings, so a tab follows the language.
const filters = [
	{ value: "all", label: (m: Messages) => m.pages.library.all, match: () => true },
	{
		value: "playlists",
		label: (m: Messages) => m.common.playlists,
		match: (item: MusicEntity) => isPlaylist(item) && !isPodcast(item),
	},
	{ value: "podcasts", label: (m: Messages) => m.common.podcasts, match: isPodcast },
	{ value: "albums", label: (m: Messages) => m.common.albums, match: isAlbum },
	{ value: "artists", label: (m: Messages) => m.common.artists, match: isArtist },
	{
		value: "songs",
		label: (m: Messages) => m.common.songs,
		match: (item: MusicEntity) => isTrack(item) && !item.episode,
	},
] as const;

export const Route = createFileRoute("/library")({
	loader: async () => {
		const library: Page<MusicEntity> = await queryMusic({ type: "library" }).catch(() => ({ items: [] }));
		// Everything the library page lists is held by definition, and it is the only free read of that:
		// nothing on a shelf, a search result or a page states whether the account already holds it.
		markHeld(library.items);
		return { library };
	},
	pendingComponent: LibraryPending,
	component: LibraryPage,
});

/** The title and the tabs depend on nothing the loader answers, so they are drawn in both states. */
function LibraryHeader({ filter, onFilter }: { filter: string; onFilter?: (value: string) => void }) {
	const m = useMessages();
	return (
		<>
			<PageTitle>{m.pages.library.title}</PageTitle>
			<Tabs value={filter} onValueChange={onFilter} className="pb-6">
				<TabsList variant="line">
					{filters.map((item) => (
						<TabsTrigger key={item.value} value={item.value}>
							{item.label(m)}
						</TabsTrigger>
					))}
				</TabsList>
			</Tabs>
		</>
	);
}

function GridSkeleton() {
	return (
		<div className="grid grid-cols-[repeat(auto-fill,minmax(9.5rem,1fr))] gap-x-4 gap-y-6">
			{Array.from({ length: 12 }, (_, index) => (
				<div key={index} className="flex flex-col gap-3">
					<Skeleton className="aspect-square w-full rounded-lg" />
					<Skeleton className="h-4 w-3/4" />
					<Skeleton className="h-3 w-1/2" />
				</div>
			))}
		</div>
	);
}

// ponytail: the tabs filter in the renderer, so a tap here while loading is not remembered.
function LibraryPending() {
	return (
		<div>
			<LibraryHeader filter="all" />
			<GridSkeleton />
		</div>
	);
}

/**
 * The library past its first page, read as the reader nears the end of it. Kept with the answer it grew
 * from, so a refetched library starts over instead of showing the old one's tail. A page that fails ends
 * the list where it got to. With nothing under the tab yet there is no end to scroll to, so the pages are
 * read until one holds a match.
 */
function useGrownLibrary(library: Page<MusicEntity>, match: (item: MusicEntity) => boolean) {
	const [grown, setGrown] = useState<{ from: Page<MusicEntity>; page: Page<MusicEntity> }>();
	const { items, continuation } = grown?.from === library ? grown.page : library;
	const sentinel = useRef<HTMLDivElement>(null);
	const unmatched = !items.some(match);

	useEffect(() => {
		const target = sentinel.current;
		if (!target || !continuation) return;
		let current = true;
		let loading = false;
		const load = async () => {
			if (loading) return;
			loading = true;
			const more = await queryMusic({ type: "library", continuation }).catch((): Page<MusicEntity> => ({ items: [] }));
			if (!current) return;
			markHeld(more.items);
			const known = new Set(items.map(entityKey));
			const fresh = more.items.filter((item) => !known.has(entityKey(item)));
			setGrown({ from: library, page: { items: [...items, ...fresh], continuation: more.continuation } });
		};
		if (unmatched) {
			void load();
			return () => {
				current = false;
			};
		}
		const observer = new IntersectionObserver(
			(entries) => entries.some((entry) => entry.isIntersecting) && void load(),
			{ root: document.getElementById("main-scrollable-area"), rootMargin: "800px 0px" }
		);
		observer.observe(target);
		return () => {
			current = false;
			observer.disconnect();
		};
	}, [library, items, continuation, unmatched]);

	return { items, sentinel: continuation ? <div ref={sentinel} aria-hidden className="h-px" /> : undefined };
}

function LibraryPage() {
	const { library } = Route.useLoaderData();
	const m = useMessages();
	const [filter, setFilter] = useState<string>("all");
	const active = filters.find((item) => item.value === filter) ?? filters[0];
	const { items, sentinel } = useGrownLibrary(library, active.match);
	const visible = items.filter(active.match);

	return (
		<div>
			<LibraryHeader filter={filter} onFilter={setFilter} />
			{visible.length ? (
				<MediaGrid items={visible} context={{ type: "library", title: active.label(m) }} />
			) : sentinel ? (
				// Nothing under this tab yet, with more of the library still to read.
				<GridSkeleton />
			) : (
				<p className="text-muted-foreground text-sm">{m.pages.library.empty}</p>
			)}
			{sentinel}
		</div>
	);
}
