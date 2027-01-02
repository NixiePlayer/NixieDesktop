import { Link, useMatchRoute } from "@tanstack/react-router";
import { ChevronLeft, ChevronRight, Music, Play, ThumbsDown, ThumbsUp } from "lucide-react";
import { type CSSProperties, Fragment, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { expandPlays, formatDuration, formatTotalDuration } from "#/lib/format";
import { useMessages } from "#/lib/i18n";
import { nextRating, rate, useRating } from "#/lib/rating";
import { useIsUnavailable } from "#/lib/unavailable";
import { cn } from "#/lib/utils";
import { usePlayback, usePlayer } from "#/player";
import type { Album, Artist, BrowseTarget, MusicEntity, Playlist, QueueContext, Track } from "#/shared/contracts";
import {
	entityArtwork,
	entityKey,
	entityKind,
	entityRank,
	entitySubtitle,
	entityTitle,
	isAlbum,
	isArtist,
	isPlaylist,
	isPlaylistItem,
	isTrack,
	trackAlbumId,
	toTracks,
} from "#/shared/entities";
import { EntityContextMenu, playCollection, TrackMenu } from "./entity-menu";
import { Button, buttonVariants } from "./ui/button";
import { Skeleton } from "./ui/skeleton";

export function Artwork({
	src,
	alt = "",
	round = false,
	className,
}: {
	src?: string;
	alt?: string;
	round?: boolean;
	className?: string;
}) {
	// A queue restored from disk carries artwork ids from a session that is gone, and a signed CDN
	// URL expires on its own, so a failed image falls back to the placeholder instead of the broken
	// icon. Holding the src that failed resets the fallback when the card is reused for another one.
	const [failed, setFailed] = useState<string>();

	return (
		<div
			className={cn(
				"relative flex aspect-square shrink-0 items-center justify-center overflow-hidden bg-muted",
				round ? "rounded-full" : "rounded-lg",
				className
			)}
		>
			{src && failed !== src ? (
				<img src={src} alt={alt} loading="lazy" className="size-full object-cover" onError={() => setFailed(src)} />
			) : (
				<Music className="text-muted-foreground/40 size-1/3" aria-hidden />
			)}
		</div>
	);
}

/** Parental advisory, as the square every other player prints beside the title. */
export function ExplicitBadge() {
	const m = useMessages();
	return (
		<span
			className="bg-muted-foreground/20 text-muted-foreground shrink-0 rounded-[3px] px-1 text-[10px] leading-4 font-semibold"
			title={m.media.explicit}
			aria-label={m.media.explicit}
		>
			E
		</span>
	);
}

/** Now-playing indicator. Three bars beat "Playing" text and take a quarter of the room. */
export function PlayingBars({ paused = false }: { paused?: boolean }) {
	const m = useMessages();
	return (
		<span
			className="flex h-3.5 items-end gap-[2px]"
			role="img"
			aria-label={paused ? m.media.paused : m.media.nowPlaying}
		>
			{[0, 0.3, 0.15].map((delay, index) => (
				<span
					key={index}
					className={cn("w-[2px] bg-primary", !paused && "equalizer-bar")}
					style={{ height: "100%", animationDelay: `${delay}s` }}
				/>
			))}
		</span>
	);
}

/**
 * The artists a row names, each linking to its own page. Upstream leaves the id empty for a name it
 * did not link, and an empty id addresses nothing, so that one stays plain text. The click is stopped
 * because these sit inside rows that play on click.
 */
export function ArtistLinks({ artists }: { artists: Artist[] }) {
	return artists.map((artist, index) => (
		<Fragment key={`${artist.id}-${index}`}>
			{index > 0 && ", "}
			{artist.id ? (
				<Link
					to="/artist/$id"
					params={{ id: artist.id }}
					className="hover:text-foreground hover:underline"
					onClick={(event) => event.stopPropagation()}
				>
					{artist.name}
				</Link>
			) : (
				artist.name
			)}
		</Fragment>
	));
}

export function entityRoute(item: MusicEntity) {
	if (isAlbum(item)) return "/album/$id" as const;
	if (isArtist(item)) return "/artist/$id" as const;
	return "/playlist/$id" as const;
}

/**
 * The artists a card or a row names, when it names any. A song carries its own, and so does a
 * release, which is why the link to that release can never wrap the whole card: an anchor inside an
 * anchor is neither valid nor reachable, and an artist name is a link everywhere else in the app.
 */
function entityArtists(item: MusicEntity): Artist[] | undefined {
	if (isPlaylistItem(item)) return item.track.artists;
	if (isTrack(item) || isAlbum(item)) return item.artists;
	return undefined;
}

export function TrackLink({
	track,
	className,
	children = track.title,
}: {
	track: Track;
	className?: string;
	children?: React.ReactNode;
}) {
	const matchRoute = useMatchRoute();
	// An episode's title opens its show, the page it belongs to the way a song belongs to its release.
	if (track.show && !matchRoute({ to: "/playlist/$id", params: { id: track.show.id } })) {
		return (
			<Link
				to="/playlist/$id"
				params={{ id: track.show.id }}
				search={{ find: undefined }}
				className={className}
				onClick={(event) => event.stopPropagation()}
			>
				{children}
			</Link>
		);
	}
	const id = trackAlbumId(track);
	// Nowhere deeper to go: upstream named no release, or the reader is already on it. Either way the
	// title is plain text that does not stop the click, so a row underneath it plays as if the click
	// had landed anywhere else on the row.
	if (!id || matchRoute({ to: "/album/$id", params: { id } })) return <span className={className}>{children}</span>;
	return (
		<Link
			to="/album/$id"
			params={{ id }}
			// The song that was clicked, so the release opens with that row marked rather than leaving the
			// reader to find it among twenty.
			search={{ track: track.id }}
			className={className}
			onClick={(event) => event.stopPropagation()}
		>
			{children}
		</Link>
	);
}

export function CollectionPlayButton({
	collection,
	className,
}: {
	collection: Album | Artist | Playlist;
	className?: string;
}) {
	const engine = usePlayer();
	const m = useMessages();

	return (
		<Button
			size="icon"
			aria-label={m.common.playTitle(entityTitle(collection, m))}
			className={className}
			onClick={() => void playCollection(engine, collection)}
		>
			<Play fill="currentColor" />
		</Button>
	);
}

/** Links `children` to the page the entity has, when it has one. */
function EntityLink({
	item,
	className,
	children,
}: {
	item: MusicEntity;
	className?: string;
	children: React.ReactNode;
}) {
	if (isPlaylistItem(item))
		return (
			<TrackLink track={item.track} className={className}>
				{children}
			</TrackLink>
		);
	if (isTrack(item))
		return (
			<TrackLink track={item} className={className}>
				{children}
			</TrackLink>
		);
	return (
		<Link
			to={entityRoute(item)}
			params={{ id: item.id }}
			className={cn("focus-visible:ring-ring/50 rounded-lg focus-visible:ring-3 focus-visible:outline-none", className)}
		>
			{children}
		</Link>
	);
}

export function MediaCard({
	item,
	queue,
	context,
	className,
	caption,
}: {
	item: MusicEntity;
	queue?: Track[];
	context?: QueueContext;
	className?: string;
	/** Replaces the line under the title, for a card that has something better to say than what it is. */
	caption?: string;
}) {
	const engine = usePlayer();
	const m = useMessages();
	const round = isArtist(item);
	const title = entityTitle(item, m);
	const artists = entityArtists(item);
	const image = (
		<Artwork
			src={entityArtwork(item)}
			round={round}
			className="w-full transition-transform duration-150 group-hover/card:scale-[1.02]"
		/>
	);
	const artwork = (
		<div className="relative">
			{/* The cover opens what the card names, a song included: only the play button over it starts
			    anything. `EntityLink` renders plain for a song upstream named no release for. */}
			<EntityLink item={item}>{image}</EntityLink>
			{isTrack(item) && (
				<Button
					size="icon"
					aria-label={m.common.playTitle(title)}
					className="absolute right-2 bottom-2 rounded-full opacity-0 shadow-lg transition-opacity group-hover/card:opacity-100 focus-visible:opacity-100"
					onClick={() => void engine.play(item, queue ?? [item], context)}
				>
					<Play fill="currentColor" />
				</Button>
			)}
			{(isAlbum(item) || isPlaylist(item)) && (
				<CollectionPlayButton
					collection={item}
					className="absolute right-2 bottom-2 rounded-full opacity-0 shadow-lg transition-opacity group-hover/card:opacity-100 focus-visible:opacity-100"
				/>
			)}
		</div>
	);

	return (
		<EntityContextMenu item={item} render={<div className={cn("group/card flex flex-col gap-3", className)} />}>
			{artwork}
			<div className={cn("flex flex-col gap-0.5", round && "items-center text-center")}>
				<EntityLink item={item} className="hover:underline">
					<span className="line-clamp-2 text-sm font-medium">{title}</span>
				</EntityLink>
				<span className="text-muted-foreground line-clamp-1 text-xs">
					{caption ?? (artists?.length ? <ArtistLinks artists={artists} /> : entitySubtitle(item, m))}
					{/* A release states its year where upstream gave one. An artist page's own shelves name
					    no artist at all (the page is the artist), so that line was empty there. */}
					{isAlbum(item) && item.year && (artists?.length ? ` • ${item.year}` : item.year)}
				</span>
			</div>
		</EntityContextMenu>
	);
}

interface RailEdges {
	start: boolean;
	end: boolean;
}

/**
 * A horizontal scroller with no scrollbar on any platform. While the pointer is over it, a round arrow
 * sits on each edge that still has content past it, the way Spotify pages its shelves, and pages the
 * rail by most of its width.
 *
 * `className` and `style` lay out the scrolling element itself. The rail is measured again when it
 * resizes and when `itemCount` or `layoutKey` change, since new items widen the content without
 * resizing the box. `compact` is for a rail a single line of chips tall.
 */
export function HorizontalRail({
	title,
	itemCount,
	layoutKey = "",
	compact = false,
	className,
	style,
	children,
}: {
	title: string;
	itemCount: number;
	layoutKey?: string;
	compact?: boolean;
	className?: string;
	style?: CSSProperties;
	children: ReactNode;
}) {
	const m = useMessages();
	const rail = useRef<HTMLDivElement>(null);
	const [edges, setEdges] = useState<RailEdges>({ start: true, end: true });
	const updateEdges = useCallback((element: HTMLDivElement) => {
		const next = {
			start: element.scrollLeft <= 1,
			end: element.scrollLeft + element.clientWidth >= element.scrollWidth - 1,
		};
		setEdges((current) => (current.start === next.start && current.end === next.end ? current : next));
	}, []);

	useEffect(() => {
		const element = rail.current;
		if (!element) return;
		updateEdges(element);
		const observer = new ResizeObserver(() => updateEdges(element));
		observer.observe(element);
		return () => observer.disconnect();
	}, [itemCount, layoutKey, updateEdges]);

	const scroll = (direction: -1 | 1) => {
		if (!rail.current) return;
		const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
		rail.current.scrollBy({
			left: direction * rail.current.clientWidth * 0.85,
			behavior: reduceMotion ? "instant" : "smooth",
		});
	};
	// Hidden arrows let clicks through to the cards under them; one with keyboard focus shows anyway.
	const arrow = cn(
		"absolute inset-y-0 z-10 my-auto rounded-full bg-popover/90 text-popover-foreground shadow-lg ring-1 ring-foreground/10 backdrop-blur-sm hover:bg-accent hover:text-accent-foreground",
		"pointer-events-none opacity-0 transition-opacity group-hover/rail:pointer-events-auto group-hover/rail:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100",
		compact ? "size-8" : "size-10 [&_svg:not([class*='size-'])]:size-5"
	);

	return (
		<div className="group/rail relative min-w-0">
			<div
				ref={rail}
				onScroll={(event) => updateEdges(event.currentTarget)}
				className={cn("snap-x overflow-x-auto [scrollbar-width:none]", className)}
				style={style}
			>
				{children}
			</div>
			{!edges.start && (
				<Button
					variant="ghost"
					size="icon"
					aria-label={m.media.scrollBackward(title)}
					className={cn(arrow, "left-2")}
					onClick={() => scroll(-1)}
				>
					<ChevronLeft />
				</Button>
			)}
			{!edges.end && (
				<Button
					variant="ghost"
					size="icon"
					aria-label={m.media.scrollForward(title)}
					className={cn(arrow, "right-2")}
					onClick={() => scroll(1)}
				>
					<ChevronRight />
				</Button>
			)}
		</div>
	);
}

/**
 * Where a shelf's own "More" leads. A playlist target opens the playlist page, and everything else is
 * a browse id Explore renders, which is the only page that takes an arbitrary one.
 */
export function BrowseLink({
	target,
	className,
	children,
}: {
	target: BrowseTarget;
	className?: string;
	children: ReactNode;
}) {
	if (target.destination === "playlist") {
		return (
			<Link
				to="/playlist/$id"
				params={{ id: target.browseId }}
				search={{ find: undefined }}
				className={className}
				title={target.title}
			>
				{children}
			</Link>
		);
	}
	return (
		<Link
			to="/explore"
			search={{ browseId: target.browseId, params: target.params }}
			className={className}
			title={target.title}
		>
			{children}
		</Link>
	);
}

export function BrowseAction({ target }: { target?: BrowseTarget }) {
	if (!target) return null;
	return (
		<BrowseLink target={target} className={buttonVariants({ variant: "outline", size: "sm" })}>
			{target.label}
		</BrowseLink>
	);
}

/**
 * The line above a shelf, a grid or a list. One component so a page whose sections are grids rather
 * than rails still names them exactly the way a rail does.
 */
export function SectionHeader({
	title,
	strapline,
	artworkUrl,
	action,
}: {
	title: string;
	strapline?: string;
	artworkUrl?: string;
	action?: ReactNode;
}) {
	return (
		<header className="flex min-w-0 items-end gap-3">
			{artworkUrl && <Artwork src={artworkUrl} round className="size-10" />}
			<div className="min-w-0 flex-1">
				{strapline && <p className="text-muted-foreground truncate text-xs font-medium">{strapline}</p>}
				<h2 className="truncate text-xl font-bold tracking-tight">{title}</h2>
			</div>
			{action}
		</header>
	);
}

/** A rail waiting for its answer, at the measurements `MediaShelf` renders, so nothing moves on the swap. */
export function ShelfSkeleton() {
	return (
		<div className="flex flex-col gap-4">
			<Skeleton className="h-7 w-48" />
			<div className="flex gap-4 overflow-hidden pb-2">
				{Array.from({ length: 6 }, (_, index) => (
					<div key={index} className="flex w-[calc((100%_-_5rem)/6)] min-w-40 shrink-0 flex-col gap-3">
						<Skeleton className="aspect-square w-full rounded-lg" />
						{/* Bar plus margins is the height of the text line each stands for. */}
						<div className="flex flex-col gap-0.5">
							<Skeleton className="my-0.5 h-4 w-3/4" />
							<Skeleton className="my-0.5 h-3 w-1/2" />
						</div>
					</div>
				))}
			</div>
		</div>
	);
}

export function MediaShelf({
	title,
	strapline,
	artworkUrl,
	itemsPerColumn,
	items,
	queue,
	context,
	showHeader = true,
	headerAction,
	layout = "cards",
}: {
	title: string;
	strapline?: string;
	artworkUrl?: string;
	itemsPerColumn?: number;
	items: MusicEntity[];
	queue?: Track[];
	context?: QueueContext;
	showHeader?: boolean;
	headerAction?: React.ReactNode;
	layout?: "cards" | "ranked";
}) {
	// Upstream never asks for more than four, so the ceiling is only ever reached by a caller of ours:
	// a destination's song shelf, which is fifty rows and wants the extra one.
	const rows = Math.min(Math.max(layout === "ranked" ? (itemsPerColumn ?? 4) : (itemsPerColumn ?? 1), 1), 5);
	const asRows = layout === "ranked" || rows > 1;

	if (!items.length) return null;
	const tracks = queue ?? toTracks(items);
	return (
		<section className="flex flex-col gap-4" aria-label={showHeader ? undefined : title}>
			{showHeader && (
				<SectionHeader title={title} strapline={strapline} artworkUrl={artworkUrl} action={headerAction} />
			)}
			<HorizontalRail
				title={title}
				itemCount={items.length}
				layoutKey={`${layout}-${rows}`}
				className={cn(
					"-mx-1 -mt-1 scroll-px-1 px-1 pt-1 pb-2",
					asRows ? "grid grid-flow-col gap-x-4 gap-y-1" : "flex gap-4"
				)}
				style={
					asRows
						? {
								gridAutoColumns: "minmax(17rem, calc((100% - 2rem) / 3))",
								gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
							}
						: undefined
				}
			>
				{items.map((item, index) =>
					asRows ? (
						<MediaRow
							key={`${entityKey(item)}-${index}`}
							item={item}
							queue={tracks}
							context={context}
							// Upstream's own chart position wins: a row dropped on the way here would otherwise
							// renumber everything under it.
							rank={entityRank(item) ?? (layout === "ranked" ? index + 1 : undefined)}
						/>
					) : (
						<MediaCard
							key={`${entityKey(item)}-${index}`}
							item={item}
							queue={tracks}
							context={context}
							className="w-[calc((100%_-_5rem)/6)] min-w-40 shrink-0 snap-start"
						/>
					)
				)}
			</HorizontalRail>
		</section>
	);
}

/**
 * One row of a mixed list. A search answers with songs, albums, artists and playlists ranked
 * against each other, and a grid of equal cards hides that ranking, so results read as a column
 * where each row says what it is, the way YouTube Music lists them.
 */
export function MediaRow({
	item,
	queue,
	context,
	rank,
}: {
	item: MusicEntity;
	queue?: Track[];
	context?: QueueContext;
	rank?: number;
}) {
	const engine = usePlayer();
	const m = useMessages();
	const { playback } = usePlayback();
	const track = isTrack(item) ? item : undefined;
	const current = track && playback.currentTrack?.id === track.id;
	const image = <Artwork src={entityArtwork(item)} round={isArtist(item)} className="size-12" />;
	const artwork = (
		<div className="relative shrink-0">
			{track ? (
				image
			) : (
				<EntityLink item={item} className="block shrink-0">
					{image}
				</EntityLink>
			)}
			{track && (
				<Button
					size="icon-sm"
					aria-label={m.common.playTitle(entityTitle(item, m))}
					className="absolute inset-0 m-auto rounded-full opacity-0 shadow-lg transition-opacity group-hover/row:opacity-100 focus-visible:opacity-100"
					onClick={() => void engine.play(track, queue ?? [track], context)}
				>
					<Play fill="currentColor" />
				</Button>
			)}
			{(isAlbum(item) || isPlaylist(item)) && (
				<CollectionPlayButton
					collection={item}
					className="absolute inset-0 m-auto rounded-full opacity-0 shadow-lg transition-opacity group-hover/row:opacity-100 focus-visible:opacity-100"
				/>
			)}
		</div>
	);

	return (
		<EntityContextMenu
			item={item}
			render={<div className="group/row hover:bg-accent flex w-full items-center gap-3 rounded-lg px-2 py-1.5" />}
		>
			{rank && <span className="text-muted-foreground w-6 shrink-0 text-right text-lg tabular-nums">{rank}</span>}
			{artwork}
			<span className="flex min-w-0 flex-1 flex-col text-left">
				<EntityLink item={item} className="min-w-0 hover:underline">
					<span className="flex min-w-0 items-center gap-1.5">
						<span className={cn("truncate text-sm font-medium", current && "text-primary")}>
							{entityTitle(item, m)}
						</span>
						{"explicit" in item && item.explicit && <ExplicitBadge />}
					</span>
				</EntityLink>
				<span className="text-muted-foreground truncate text-xs">
					<EntityDetail item={item} />
				</span>
			</span>
			{/* A shelf row often arrives without one, and "0:00" states a length rather than omitting it. */}
			{track && track.durationSeconds > 0 && (
				<span className="text-muted-foreground text-sm tabular-nums">{formatDuration(track.durationSeconds)}</span>
			)}
		</EntityContextMenu>
	);
}

/**
 * "Song • Daft Punk • 96M plays", "Album • 2013", "Artist • 806K monthly listeners", the line under a
 * mixed row. The play count reads here rather than beside the length, because upstream leaves it out
 * of as many rows as it leaves out a duration and a column that empty is worse than a longer line.
 */
export function EntityDetail({ item }: { item: MusicEntity }) {
	const m = useMessages();
	// Only a song or a release names artists, and only those become links. Everything else keeps the
	// one line upstream gave it.
	const artists = isTrack(item) || isAlbum(item) ? item.artists : undefined;
	const detail = artists?.length ? undefined : entitySubtitle(item, m);
	// An artist upstream states no count for falls back to its own kind, which the line already opens
	// with: "Artist • Artist" is what printing it anyway reads as.
	const subtitle = detail === entityKind(item, m) ? undefined : detail;
	// Named here rather than left to a column header, since this is one line and not a table.
	const plays = isTrack(item) && item.plays ? expandPlays(item.plays) : undefined;

	return (
		<>
			{entityKind(item, m)}
			{artists?.length ? (
				<>
					{" • "}
					<ArtistLinks artists={artists} />
				</>
			) : (
				subtitle && ` • ${subtitle}`
			)}
			{plays && ` • ${m.media.plays(plays)}`}
		</>
	);
}

export function MediaList({
	items,
	context,
	/** A chart, where every row states its place. Elsewhere a list is just a list. */
	ranked = false,
}: {
	items: MusicEntity[];
	context?: QueueContext;
	ranked?: boolean;
}) {
	const tracks = toTracks(items);

	return (
		<div className="flex flex-col">
			{items.map((item, index) => (
				<MediaRow
					key={entityKey(item)}
					item={item}
					queue={tracks}
					context={context}
					// The same rule as a ranked shelf: upstream's own position, since the rows it dropped
					// would otherwise renumber every row under them.
					rank={entityRank(item) ?? (ranked ? index + 1 : undefined)}
				/>
			))}
		</div>
	);
}

/** `MediaList` waiting for its answer, at the measurements `MediaRow` renders. */
export function MediaListSkeleton({ rows }: { rows: number }) {
	return (
		<div className="flex flex-col">
			{Array.from({ length: rows }, (_, index) => (
				<div key={index} className="flex items-center gap-3 px-2 py-1.5">
					<Skeleton className="size-12 shrink-0 rounded-lg" />
					{/* Bar plus margins is the height of the text line each stands for. */}
					<div className="flex min-w-0 flex-1 flex-col">
						<Skeleton className="my-0.5 h-4 w-1/3" />
						<Skeleton className="my-0.5 h-3 w-1/5" />
					</div>
				</div>
			))}
		</div>
	);
}

export function MediaGrid({ items, context }: { items: MusicEntity[]; context?: QueueContext }) {
	const tracks = toTracks(items);

	return (
		<div className="grid grid-cols-[repeat(auto-fill,minmax(9.5rem,1fr))] gap-x-4 gap-y-6">
			{items.map((item) => (
				<MediaCard key={entityKey(item)} item={item} queue={tracks} context={context} />
			))}
		</div>
	);
}

/** A release: an album or a playlist. An artist page leads with its own banner instead. */
export function DetailHeader({
	kind,
	title,
	meta,
	artworkUrl,
	actions,
}: {
	kind: string;
	title: string;
	meta: React.ReactNode;
	artworkUrl?: string;
	actions?: React.ReactNode;
}) {
	return (
		<header className="flex items-end gap-6 pb-8">
			<Artwork src={artworkUrl} className="size-44 shadow-lg" />
			<div className="flex min-w-0 flex-col gap-2 pb-1">
				<span className="text-muted-foreground text-xs font-medium tracking-wide uppercase">{kind}</span>
				<h1 className="text-3xl leading-tight font-bold tracking-tight">{title}</h1>
				<p className="text-muted-foreground line-clamp-2 text-sm">{meta}</p>
				{actions && <div className="flex flex-wrap items-center gap-2 pt-2">{actions}</div>}
			</div>
		</header>
	);
}

/**
 * An album or a playlist waiting for its answer, at `DetailHeader`'s and a track row's measurements.
 * The global pending state is a grid of covers, which resolved into a header over a list and moved
 * everything under the pointer on the swap.
 */
export function DetailSkeleton() {
	return (
		<div>
			<div className="flex items-end gap-6 pb-8">
				<Skeleton className="size-44 shrink-0 rounded-lg" />
				<div className="flex min-w-0 flex-1 flex-col gap-3 pb-1">
					<Skeleton className="h-3 w-16" />
					<Skeleton className="h-8 w-2/5" />
					<Skeleton className="h-4 w-1/4" />
					<Skeleton className="mt-2 h-8 w-24" />
				</div>
			</div>
			<div className="flex flex-col gap-3 px-2">
				{Array.from({ length: 10 }, (_, index) => (
					<Skeleton key={index} className="h-10 w-full" />
				))}
			</div>
		</div>
	);
}

export function PageTitle({ children }: { children: React.ReactNode }) {
	return <h1 className="pb-6 text-2xl font-bold tracking-tight">{children}</h1>;
}

/**
 * The columns of a track list, shared by its rows and the header above them. Inline rather than a
 * Tailwind class because the template varies with the columns a page has to state, and a class name
 * built at runtime is one the compiler never sees. The count and the trailing cell are fixed widths
 * where the rest flex: every row is a grid of its own, so an `auto` column sizes to that row's own
 * content and would land somewhere different on each one.
 */
function trackColumns(columns: TrackColumns) {
	const template = [
		"2rem",
		columns.album ? "minmax(0,2fr)" : "minmax(0,1fr)",
		columns.album && "minmax(0,1fr)",
		columns.plays && "8rem",
		columns.rating && "4.5rem",
		"7rem",
	];
	return { gridTemplateColumns: template.filter(Boolean).join(" ") };
}

interface TrackColumns {
	album: boolean;
	plays: boolean;
	rating: boolean;
}

/** Named columns, for the one page whose rows are a table rather than a shelf. */
function TrackHeader({ columns }: { columns: TrackColumns }) {
	const m = useMessages();
	return (
		<div
			className="text-muted-foreground mb-2 grid items-center gap-4 border-b px-2 pb-2 text-xs font-medium tracking-wide uppercase"
			style={trackColumns(columns)}
		>
			<span className="text-center">#</span>
			<span>{m.media.columns.name}</span>
			{columns.album && <span>{m.media.columns.album}</span>}
			{columns.plays && <span className="text-right">{m.media.columns.plays}</span>}
			{/* Words for the thumbs would be the account's actions, which are longer than the column and
			    not what a heading says. The icons are the headings. */}
			{columns.rating && (
				<span className="flex justify-self-end">
					<span className="flex size-8 items-center justify-center">
						<ThumbsUp role="img" aria-label={m.media.columns.liked} className="size-4" />
					</span>
					<span className="flex size-8 items-center justify-center">
						<ThumbsDown role="img" aria-label={m.media.columns.disliked} className="size-4" />
					</span>
				</span>
			)}
			<span className="flex items-center justify-end gap-1">
				{m.media.columns.duration}
				{/* Stands in for the row menu, so the word ends where every length under it does. */}
				<span className="size-8" aria-hidden />
			</span>
		</div>
	);
}

/**
 * The account's rating for one row. A component of its own because reading it costs a request per
 * track, so only a list that shows the column pays for it, and `useRating` holds the answer in a
 * store the player bar's thumbs and every row menu write through: rating a track from any of them
 * lights the others.
 *
 * ponytail: that is one `/next` per row, fired together when the page mounts, since nothing upstream
 * states a whole list's ratings at once. If an album's worth of them ever reads slowly or draws a
 * rate limit, the fix is a batched read in main, not a smaller column.
 */
function TrackRating({ track }: { track: Track }) {
	const rating = useRating(track.id);
	const m = useMessages();
	const thumb = (control: "like" | "dislike", Icon: typeof ThumbsUp, label: string) => (
		<Button
			variant="ghost"
			size="icon-sm"
			aria-label={label}
			aria-pressed={rating === control}
			// Unrated thumbs stay out of the way until the row is under the pointer or the keyboard,
			// the way the play button in the index column does. A rating that is set always shows.
			className={cn(
				"text-muted-foreground opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100",
				rating === control &&
					(control === "like" ? "text-primary opacity-100" : "aria-pressed:text-foreground opacity-100")
			)}
			// The row underneath plays on click, and rating a track is not a way of asking for that.
			onClick={(event) => {
				event.stopPropagation();
				void rate(track.id, nextRating(control, rating));
			}}
		>
			<Icon fill={rating === control ? "currentColor" : "none"} />
		</Button>
	);

	return (
		<span className="flex items-center justify-self-end">
			{thumb("like", ThumbsUp, m.media.like)}
			{thumb("dislike", ThumbsDown, m.media.dislike)}
		</span>
	);
}

export function TrackRow({
	track,
	index,
	queue,
	context,
	showAlbum = true,
	showPlays = false,
	showRating = false,
	marked = false,
	action,
}: {
	track: Track;
	index: number;
	queue: Track[];
	context?: QueueContext;
	showAlbum?: boolean;
	/** Whole-list, not per-row: a column only some rows reserve is a column that lands nowhere. */
	showPlays?: boolean;
	showRating?: boolean;
	/** The row the reader asked for on the way in. The hover fill, held, since it says the same thing. */
	marked?: boolean;
	/** Menu items only this row's owner can offer, appended to the shared menu below. */
	action?: React.ReactNode;
}) {
	const columns = { album: showAlbum, plays: showPlays, rating: showRating };
	const engine = usePlayer();
	const m = useMessages();
	const { playback } = usePlayback();
	const current = playback.currentTrack?.id === track.id;
	// Paused, idle after the queue ran out, or failed: the row offers play back on hover.
	const running = playback.status === "playing" || playback.status === "loading";
	// Greyed the way YouTube Music greys it, and still listed: a release with rows missing reads as
	// broken, and its numbering would skip. The menu stays, since saving the row still works.
	const unavailable = useIsUnavailable()(track);
	const row = useRef<HTMLDivElement>(null);

	// A release runs longer than the window, so the marked row is often below the fold and a highlight
	// nobody can see is no indication at all. `nearest` is what makes this cost nothing when the row
	// already shows, and the scroll margin keeps it off the bottom edge when it does not. A passive
	// effect is deliberate: the router scrolls the page to the top from a layout effect, and every one
	// of those runs before any of these, so this lands after it rather than under it.
	useEffect(() => {
		if (marked) row.current?.scrollIntoView({ block: "nearest" });
	}, [marked]);

	return (
		<EntityContextMenu
			item={track}
			extra={action}
			render={
				<div
					ref={row}
					className={cn(
						"group/row hover:bg-accent grid cursor-pointer items-center gap-4 rounded-lg px-2 py-1.5",
						marked && "bg-accent scroll-mb-24",
						unavailable && "cursor-default opacity-50"
					)}
					style={trackColumns(columns)}
					title={unavailable ? m.media.unavailable : undefined}
					// The row plays, like every mixed row in the app: the artist links stop the click, and the
					// play button in the index column is the keyboard path. The containment test is what keeps
					// the row's own menu off this handler. A React portal (the menu popup, its submenus, the
					// "New playlist" dialog) leaves the row's DOM and stays its child in the React tree, and a
					// synthetic event travels that tree, so without this every menu item ran its command and
					// then played this row on top of it.
					// `target` is an `EventTarget`, and `instanceof` is what narrows it rather than a cast
					// asserting what the type does not know.
					onClick={(event) => {
						if (unavailable || !(event.target instanceof Node) || !row.current?.contains(event.target)) return;
						void engine.play(track, queue, context);
					}}
				/>
			}
		>
			<div className="text-muted-foreground flex h-8 items-center justify-center text-sm">
				{current && running ? (
					<PlayingBars paused={playback.status !== "playing"} />
				) : unavailable ? (
					index + 1
				) : (
					<>
						<span className="group-hover/row:hidden">{current ? <PlayingBars paused /> : index + 1}</span>
						<Button
							variant="ghost"
							size="icon-sm"
							aria-label={m.common.playTitle(track.title)}
							className="hidden group-hover/row:inline-flex"
							// Resuming the current row passes no track, so the engine keeps its position
							// instead of tearing the deck down and starting over, which is also why this
							// click cannot reach the row underneath.
							onClick={(event) => {
								event.stopPropagation();
								void (current ? engine.play() : engine.play(track, queue, context));
							}}
						>
							<Play fill="currentColor" />
						</Button>
					</>
				)}
			</div>
			<div className="flex min-w-0 items-center gap-3">
				<Artwork src={track.artworkUrl} className="size-10" />
				<span className="flex min-w-0 flex-col items-start">
					<span className="flex max-w-full min-w-0 items-center gap-1.5">
						<TrackLink
							track={track}
							className={cn("truncate text-sm font-medium hover:underline", current && "text-primary")}
						/>
						{track.explicit && <ExplicitBadge />}
					</span>
					<span className="text-muted-foreground max-w-full truncate text-xs">
						<ArtistLinks artists={track.artists} />
					</span>
				</span>
			</div>
			{/* Empty when upstream named no release. "Single" was a guess, and it read as one on every row
			    of a page whose rows carry no release at all. */}
			{showAlbum && (
				<TrackLink track={track} className="text-muted-foreground truncate text-sm hover:underline">
					{track.album?.title}
				</TrackLink>
			)}
			{/* Its own column, and only where the whole list has one: upstream states a count for an
			    album's rows and for an artist's top songs, and for very little else. */}
			{showPlays && (
				<span className="text-muted-foreground truncate text-right text-sm tabular-nums">
					{track.plays && expandPlays(track.plays)}
				</span>
			)}
			{/* An episode is not rated, and its empty cell still holds the column for the rows around it. */}
			{showRating && (track.episode ? <span /> : <TrackRating track={track} />)}
			<div className="flex items-center justify-end gap-1">
				{/* The cell holds its width whether or not there is a length in it: `auto` collapsed on the
				    rows that state none, and every column before it slid right on those rows alone. */}
				<span className="text-muted-foreground w-11 text-right text-sm tabular-nums">
					{track.durationSeconds > 0 && formatDuration(track.durationSeconds)}
				</span>
				<TrackMenu track={track} extra={action} className="text-muted-foreground" />
			</div>
		</EntityContextMenu>
	);
}

/**
 * An episode as YouTube Music draws one: read before it is played, so a paragraph rather than a table
 * row. The summary is what tells a daily show's episodes apart, and a column headed "Album" means
 * nothing for one. It keeps `TrackRow`'s split: the row and the button over the artwork play, the
 * title opens the show.
 */
function EpisodeRow({
	track,
	queue,
	context,
	marked,
	action,
}: {
	track: Track;
	queue: Track[];
	context?: QueueContext;
	marked: boolean;
	action?: React.ReactNode;
}) {
	const engine = usePlayer();
	const m = useMessages();
	const { playback } = usePlayback();
	const current = playback.currentTrack?.id === track.id;
	const running = playback.status === "playing" || playback.status === "loading";
	// Greyed and kept, as in `TrackRow`.
	const unavailable = useIsUnavailable()(track);
	const row = useRef<HTMLDivElement>(null);
	const meta = [track.published, track.durationSeconds > 0 && formatTotalDuration(track.durationSeconds, m)]
		.filter(Boolean)
		.join(" • ");

	// The same passive scroll `TrackRow` makes, for the same reason.
	useEffect(() => {
		if (marked) row.current?.scrollIntoView({ block: "nearest" });
	}, [marked]);

	return (
		<EntityContextMenu
			item={track}
			extra={action}
			render={
				<div
					ref={row}
					className={cn(
						"group/row hover:bg-accent flex cursor-pointer gap-4 rounded-lg p-3",
						marked && "bg-accent scroll-mb-24",
						unavailable && "cursor-default opacity-50"
					)}
					title={unavailable ? m.media.unavailable : undefined}
					// The containment test is `TrackRow`'s: a portaled menu stays a React child of the row.
					onClick={(event) => {
						if (unavailable || !(event.target instanceof Node) || !row.current?.contains(event.target)) return;
						void engine.play(track, queue, context);
					}}
				/>
			}
		>
			<div className="relative shrink-0 self-start">
				<Artwork src={track.artworkUrl} className="aspect-video w-28" />
				<div className="absolute inset-0 flex items-center justify-center">
					{current && running ? (
						<span className="bg-background/80 flex size-8 items-center justify-center rounded-full">
							<PlayingBars paused={playback.status !== "playing"} />
						</span>
					) : unavailable ? null : (
						<Button
							variant="secondary"
							size="icon-sm"
							aria-label={m.common.playTitle(track.title)}
							className="rounded-full opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100"
							onClick={(event) => {
								event.stopPropagation();
								void (current ? engine.play() : engine.play(track, queue, context));
							}}
						>
							<Play fill="currentColor" />
						</Button>
					)}
				</div>
			</div>
			<div className="flex min-w-0 flex-1 flex-col gap-1.5">
				<div className="flex items-start gap-2">
					<span className="flex min-w-0 flex-1 flex-col">
						<TrackLink
							track={track}
							className={cn("line-clamp-2 text-sm font-medium hover:underline", current && "text-primary")}
						/>
						<span className="text-muted-foreground truncate text-xs">
							<ArtistLinks artists={track.artists} />
						</span>
					</span>
					<TrackMenu track={track} extra={action} className="text-muted-foreground" />
				</div>
				{track.description && <p className="text-muted-foreground line-clamp-2 text-sm">{track.description}</p>}
				{meta && <span className="text-muted-foreground text-xs tabular-nums">{meta}</span>}
			</div>
		</EntityContextMenu>
	);
}

export function TrackList({
	tracks,
	context,
	showAlbum = true,
	headers = false,
	marked,
	renderAction,
}: {
	tracks: Track[];
	context?: QueueContext;
	showAlbum?: boolean;
	/** A page whose rows are the page. A shelf of five stays a shelf and names no columns. */
	headers?: boolean;
	/** The track the reader followed a link to get here, if any. */
	marked?: string;
	/** Menu items only this list's owner can offer, by row: a playlist reorders and removes. */
	renderAction?: (index: number) => React.ReactNode;
}) {
	// One count in the list is enough to give every row the column: it is what the header names, and
	// upstream states the count for all of a list's rows or for none of them. The thumbs go with the
	// table for a harder reason: reading a rating costs a request per track, and a shelf of five on a
	// page of shelves is not where that is worth spending.
	// A show's page is all episodes, which have no thumbs, so it names no column for them either.
	const columns = {
		album: showAlbum,
		plays: tracks.some((track) => track.plays),
		rating: headers && !tracks.every((track) => track.episode),
	};

	// A page of nothing but episodes (a show, "New episodes", "Episodes for later") is not a table.
	if (headers && tracks.length && tracks.every((track) => track.episode)) {
		return (
			<div className="flex flex-col gap-1">
				{tracks.map((track, index) => (
					<EpisodeRow
						key={`${track.id}-${index}`}
						track={track}
						queue={tracks}
						context={context}
						marked={marked === track.id}
						action={renderAction?.(index)}
					/>
				))}
			</div>
		);
	}

	return (
		<div className="flex flex-col">
			{headers && <TrackHeader columns={columns} />}
			{tracks.map((track, index) => (
				<TrackRow
					key={`${track.id}-${index}`}
					track={track}
					index={index}
					queue={tracks}
					context={context}
					showAlbum={columns.album}
					showPlays={columns.plays}
					showRating={columns.rating}
					marked={marked === track.id}
					action={renderAction?.(index)}
				/>
			))}
		</div>
	);
}
