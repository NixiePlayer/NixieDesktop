import { Await, createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { Play } from "lucide-react";
import { playCollection } from "#/components/entity-menu";
import {
	Artwork,
	entityRoute,
	ExplicitBadge,
	MediaList,
	MediaListSkeleton,
	MediaShelf,
	PageTitle,
	ShelfSkeleton,
} from "#/components/media";
import { Skeleton } from "#/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "#/components/ui/tabs";
import { queryMusic } from "#/lib/api";
import { formatDuration } from "#/lib/format";
import { useMessages } from "#/lib/i18n";
import { cn } from "#/lib/utils";
import { usePlayer } from "#/player";
import type { Artist, MusicEntity, Page, QueueContext, Track } from "#/shared/contracts";
import {
	byPopularity,
	entityArtwork,
	entityKind,
	entitySubtitle,
	entityTitle,
	isAlbum,
	isArtist,
	isPodcast,
	isTrack,
	searchAnchor,
	trackAlbumId,
	toTracks,
	withKnownArtists,
} from "#/shared/entities";
import type { Messages } from "#/shared/i18n";

type SearchFilter = "all" | "songs" | "albums" | "artists" | "playlists";

const filters: SearchFilter[] = ["all", "songs", "albums", "artists", "playlists"];

export const Route = createFileRoute("/search")({
	validateSearch: (search: Record<string, unknown>) => ({
		q: typeof search.q === "string" ? search.q.slice(0, 200) : "",
		filter: filters.includes(String(search.filter) as SearchFilter)
			? (search.filter as SearchFilter)
			: ("all" as const),
	}),
	loaderDeps: ({ search: { q, filter } }) => ({ q, filter }),
	loader: async ({ deps }) => {
		if (!deps.q) return { items: [], artist: undefined };
		const page = await queryMusic({
			type: "search",
			query: deps.q,
			filter: deps.filter === "all" ? undefined : deps.filter,
		});
		// Only the unfiltered search is ranked across kinds, so only it has a result worth anchoring on.
		const { artistId } = searchAnchor(deps.filter === "all" ? page.items[0] : undefined);
		return {
			...page,
			// Unawaited on purpose: the results paint now and this fills the shelves in when it lands.
			// The catch is load-bearing. `Await` is `React.use` on React 19, so a rejection throws
			// during render, and with no error component on this route it would take the whole app
			// shell down to the root boundary over a section nobody asked for.
			artist: artistId
				? queryMusic({ type: "artist", id: artistId }).catch((): Page<MusicEntity> => ({ items: [] }))
				: undefined,
		};
	},
	pendingComponent: SearchPending,
	component: SearchPage,
});

/**
 * The title and the tabs, drawn by the page and by its pending state alike. Neither depends on the
 * answer, and a tab tapped into a filter the cache does not hold used to throw both out for the global
 * grid skeleton, taking away the row the reader had just tapped and the only place to tap next.
 */
function SearchHeader() {
	const { q, filter } = Route.useSearch();
	const navigate = useNavigate({ from: Route.fullPath });
	const m = useMessages();
	// Our own filters, not chips upstream sends, so their names are ours to translate.
	const labels: Record<SearchFilter, string> = {
		all: m.pages.search.all,
		songs: m.common.songs,
		albums: m.common.albums,
		artists: m.common.artists,
		playlists: m.common.playlists,
	};
	return (
		<>
			<PageTitle>{q ? m.pages.search.resultsFor(q) : m.pages.search.title}</PageTitle>
			<Tabs
				value={filter}
				onValueChange={(value) => void navigate({ search: { q, filter: value as SearchFilter } })}
				className="pb-6"
			>
				<TabsList variant="line">
					{filters.map((value) => (
						<TabsTrigger key={value} value={value}>
							{labels[value]}
						</TabsTrigger>
					))}
				</TabsList>
			</Tabs>
		</>
	);
}

/**
 * The card and the artist's top songs, drawn by the page and by its pending state alike. Under 896px
 * of column the songs wrap below the card: half of anything narrower is the artwork and a few
 * characters. The number clears the step the rail's labels make at 960px (a 348px column becomes 464px
 * as the window narrows), which would otherwise split the block as the window shrinks.
 *
 * Side by side, the card is centred against the songs, so the row is held at the height of five of
 * them (a 32px heading, five 60px rows): an artist with fewer, or none, must not move the card the
 * reader is already on. Stacked, nothing is held, since the hole would sit in the middle of the page.
 */
const TOP_BLOCK = "grid grid-cols-1 gap-x-8 gap-y-10 @4xl:min-h-83 @4xl:grid-cols-2";
const TOP_SONGS = 5;

/**
 * The page before its answer. A filtered tab resolves into a list, and the unfiltered one into the
 * layout nearly every search gets, a top result with an artist behind it. Whether two shelves or three
 * follow depends on what the top result is, so the heading that comes after them is not drawn yet.
 */
function SearchPending() {
	const { q, filter } = Route.useSearch();
	return (
		<div className="@container">
			<SearchHeader />
			{q &&
				(filter === "all" ? (
					<div className="flex flex-col gap-10">
						<div className={TOP_BLOCK}>
							<TopResultSkeleton />
							<TopSongsSkeleton />
						</div>
						<ShelfSkeleton />
						<ShelfSkeleton />
						<ShelfSkeleton />
					</div>
				) : (
					<MediaListSkeleton rows={8} />
				))}
		</div>
	);
}

function TopResultSkeleton() {
	const m = useMessages();
	return (
		<section className="flex flex-col">
			<h2 className="text-muted-foreground pb-3 text-sm font-medium">{m.pages.search.topResult}</h2>
			<div className="flex flex-1 items-center gap-6">
				<Skeleton className="size-44 shrink-0 rounded-lg" />
				<div className="flex min-w-0 flex-1 flex-col gap-3">
					<Skeleton className="h-3 w-16" />
					<Skeleton className="h-8 w-3/5" />
					<Skeleton className="h-4 w-2/5" />
				</div>
			</div>
		</section>
	);
}

function TopSongsSkeleton() {
	const m = useMessages();
	return (
		<section className="flex flex-col">
			<h2 className="text-muted-foreground pb-3 text-sm font-medium">{m.common.songs}</h2>
			<MediaListSkeleton rows={TOP_SONGS} />
		</section>
	);
}

function SearchPage() {
	const { q, filter } = Route.useSearch();
	const { items, artist } = Route.useLoaderData();
	const m = useMessages();
	const context: QueueContext = { type: "search", title: m.pages.search.resultsFor(q) };
	// Only the unfiltered search is ranked across kinds, and `withSearchTopResult` puts the one
	// YouTube Music is most confident about at the head of the page. A filtered tab is a plain list.
	const top = filter === "all" ? items[0] : undefined;
	const { artistId, from } = searchAnchor(top);
	// What the top result points at is promoted above, so it does not read twice on the way down.
	// The rest of the ranking is left exactly as YouTube ordered it, including whatever the artist
	// shelves happen to repeat: those land later, and rewriting the list under the reader flickers.
	const promoted = new Set(from.map((item) => ("id" in item ? item.id : "")));
	const rest = (top ? items.slice(1) : items).filter((item) => !("id" in item) || !promoted.has(item.id));

	// The top bar owns query entry now, so this page is only results and their filter.
	return (
		// The block below splits on the column's own width, not the window's: the rail and the Now panel
		// each open without the window changing size, so `lg` still promised two columns in a column
		// with room for one, and the top result's text was squeezed out of existence.
		<div className="@container">
			<SearchHeader />

			{q && items.length ? (
				<div className="flex flex-col gap-10">
					{top && (
						<div className={artistId && artist ? TOP_BLOCK : "grid grid-cols-1"}>
							<TopResult item={top} queue={toTracks(items)} context={context} details={artist} />
							{artistId && artist && (
								<Await promise={artist} fallback={<TopSongsSkeleton />}>
									{(page) => <ArtistTopSongs items={page.items} artistId={artistId} />}
								</Await>
							)}
						</div>
					)}
					{top && (
						<FromThis
							title={m.pages.search.fromThis(kindOf(top), entityKind(top, m))}
							items={withKnownArtists(from, items)}
							details={artist}
						/>
					)}
					{artistId && artist && (
						<Await
							promise={artist}
							fallback={
								<>
									<ShelfSkeleton />
									<ShelfSkeleton />
								</>
							}
						>
							{(page) => <ArtistSections items={page.items} artistId={artistId} ranked={items} />}
						</Await>
					)}
					<section className="flex flex-col gap-4">
						{(artistId || from.length > 0) && (
							<h2 className="text-xl font-bold tracking-tight">{m.pages.search.moreResults}</h2>
						)}
						<MediaList items={rest} context={context} />
					</section>
				</div>
			) : (
				<p className="text-muted-foreground text-sm">{q ? m.pages.search.noResults : m.pages.search.prompt}</p>
			)}
		</div>
	);
}

/**
 * What the top result is, in words no language changes. The shelf under it agrees in gender in Italian,
 * so it cannot be named off the localised kind the way English lowercases it.
 */
function kindOf(item: MusicEntity) {
	const track = "track" in item ? item.track : isTrack(item) ? item : undefined;
	if (track) return track.episode ? "episode" : "song";
	if (isAlbum(item)) return "album";
	if (isArtist(item)) return "artist";
	return isPodcast(item) ? "podcast" : "playlist";
}

/**
 * What the top result points at. The artist nearly always has a row in the same ranking, which is where
 * its photo comes from. Only one that does not waits for the artist page.
 */
function FromThis({
	title,
	items,
	details,
}: {
	title: string;
	items: MusicEntity[];
	details?: Promise<Page<MusicEntity>>;
}) {
	const shelf = <MediaShelf title={title} items={items} />;
	if (!details || !items.some((item) => isArtist(item) && !item.artworkUrl)) return shelf;
	return (
		<Await promise={details} fallback={shelf}>
			{(page) => <MediaShelf title={title} items={withKnownArtists(items, page.items)} />}
		</Await>
	);
}

/** By id, never "the first artist on the page": an artist page carries related artists too. */
function artistContext(items: MusicEntity[], artistId: string, m: Messages): QueueContext {
	const artist = items.find((item): item is Artist => isArtist(item) && item.id === artistId);
	return { type: "radio", id: artistId, title: artist?.name ?? m.common.artist };
}

/**
 * The half that sits beside the top result. Five rows, because the block reads as two columns of
 * roughly one height; the rest of the catalogue is a click away on the artist page. No album column:
 * every row here belongs to the same artist, and the length reads at the end of the row instead.
 */
function ArtistTopSongs({ items, artistId }: { items: MusicEntity[]; artistId: string }) {
	const m = useMessages();
	const tracks = toTracks(items).slice(0, TOP_SONGS);
	if (!tracks.length) return null;

	return (
		<section className="flex flex-col">
			<h2 className="text-muted-foreground pb-3 text-sm font-medium">{m.common.songs}</h2>
			<MediaList items={tracks} context={artistContext(items, artistId, m)} />
		</section>
	);
}

/**
 * The artist the top result belongs to, opened for real rather than guessed at from the ranking:
 * a search returns whichever few releases scored well, an artist page returns the catalogue.
 */
function ArtistSections({
	items,
	artistId,
	ranked,
}: {
	items: MusicEntity[];
	artistId: string;
	ranked: MusicEntity[];
}) {
	const m = useMessages();
	return (
		<>
			{/* The artist's own top songs rank harder than the search does, so they go first. */}
			<MediaShelf
				title={m.common.albums}
				items={byPopularity(items.filter(isAlbum), [...toTracks(items), ...ranked])}
			/>
			<MediaShelf
				title={m.pages.search.fansMightAlsoLike}
				items={items.filter(isArtist).filter((item) => item.id !== artistId)}
			/>
		</>
	);
}

/**
 * The top result carries no frame of its own: a cover and what the row knows, sitting on the page
 * next to the songs. `details` is the same artist promise the shelves below wait on, and only an
 * artist top result reads anything out of it, since a search row is the only description a song or
 * an album has and it already prints one.
 */
function TopResult({
	item,
	queue,
	context,
	details,
}: {
	item: MusicEntity;
	queue: Track[];
	context: QueueContext;
	details?: Promise<Page<MusicEntity>>;
}) {
	const engine = usePlayer();
	const m = useMessages();
	const track = isTrack(item) ? item : undefined;
	// A search never returns a playlist row, which is the one entity with nowhere of its own to go.
	if ("track" in item) return null;

	const title = entityTitle(item, m);
	const releaseId = track && trackAlbumId(track);
	// A release or an artist carries no songs on a search row, so playing one opens it first.
	const playEntity = () => (track ? engine.play(track, queue, context) : playCollection(engine, item, title));

	// The kind is the line above, so an artist upstream states no count for would read "Artist" twice.
	const detail = entitySubtitle(item, m);
	const subtitle = detail === entityKind(item, m) ? undefined : detail;
	const meta = [
		isAlbum(item) ? item.year : undefined,
		isAlbum(item) && item.trackCount ? m.common.songCount(item.trackCount) : undefined,
		track && track.durationSeconds > 0 ? formatDuration(track.durationSeconds) : undefined,
	]
		.filter(Boolean)
		.join(" · ");

	const artwork = (
		<div className="relative shrink-0">
			<Artwork
				src={entityArtwork(item)}
				round={isArtist(item)}
				className="size-44 shadow-lg transition-[transform,box-shadow] duration-200 group-hover/top:scale-[1.02] group-hover/top:shadow-xl"
			/>
			{/* Decorative: whatever owns the cover is already the control, a song's whole block or the
			    button around this one. A second control inside either is neither valid nor reachable. */}
			<span
				aria-hidden
				className="bg-primary text-primary-foreground pointer-events-none absolute right-3 bottom-3 flex size-11 items-center justify-center rounded-full opacity-0 shadow-lg transition-opacity group-hover/top:opacity-100"
			>
				<Play fill="currentColor" className="size-5" />
			</span>
		</div>
	);

	const info = (
		<div className="flex min-w-0 flex-col gap-1 text-left">
			<span className="text-muted-foreground text-xs font-medium tracking-wide uppercase">{entityKind(item, m)}</span>
			<span className="line-clamp-4 text-2xl font-bold tracking-tight text-balance wrap-break-word group-hover/open:underline @min-[13rem]:text-3xl @3xs:text-4xl">
				{title}
			</span>
			{/* A byline names people and reads at full weight. An artist's line is a count, which is
			    muted here for the same reason the meta line under it is. */}
			{subtitle && (
				<span
					className={cn("line-clamp-2 text-sm font-medium wrap-break-word", isArtist(item) && "text-muted-foreground")}
				>
					{subtitle}
				</span>
			)}
			{(meta || (track && track.explicit)) && (
				<span className="text-muted-foreground flex items-center gap-2 text-sm">
					{meta}
					{track?.explicit && <ExplicitBadge />}
				</span>
			)}
			{isArtist(item) && details && (
				// Two lines are held open from the first paint, so the bio does not shove the
				// block down the column when the artist page lands a round-trip later.
				<span className="block min-h-11 pt-1">
					<Await promise={details} fallback={<span aria-hidden />}>
						{(page) => (
							<span className="text-muted-foreground line-clamp-2 text-sm">
								{page.items.find((entry): entry is Artist => isArtist(entry) && entry.id === item.id)?.description}
							</span>
						)}
					</Await>
				</span>
			)}
		</div>
	);

	// A container of its own: the title is sized by the room beside the cover, which is narrower in half
	// of a wide column than in the whole of a middling one.
	const linkClass =
		"group/open focus-visible:ring-ring/50 @container flex min-w-0 flex-1 items-center self-stretch rounded-xl focus-visible:ring-3 focus-visible:outline-none";
	const linkedInfo = track ? (
		releaseId ? (
			<Link to="/album/$id" params={{ id: releaseId }} search={{ track: track.id }} className={linkClass}>
				{info}
			</Link>
		) : (
			<div className="@container min-w-0 flex-1">{info}</div>
		)
	) : (
		<Link to={entityRoute(item)} params={{ id: item.id }} className={linkClass}>
			{info}
		</Link>
	);

	// The block is centred against whatever height the songs beside it take. The cover plays and
	// the text opens the result, including the release behind a song.
	return (
		<section className="flex flex-col">
			<h2 className="text-muted-foreground pb-3 text-sm font-medium">{m.pages.search.topResult}</h2>
			<div className="group/top flex h-full w-full flex-1 items-center gap-6">
				<button
					aria-label={m.common.playTitle(title)}
					className="focus-visible:ring-ring/50 rounded-lg focus-visible:ring-3 focus-visible:outline-none"
					onClick={() => void playEntity()}
				>
					{artwork}
				</button>
				{linkedInfo}
			</div>
		</section>
	);
}
