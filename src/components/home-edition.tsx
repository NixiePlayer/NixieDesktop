import { Link } from "@tanstack/react-router";
import { ChevronLeft, ChevronRight, Play, RefreshCw } from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import { EntityContextMenu } from "#/components/entity-menu";
import {
	ArtistLinks,
	Artwork,
	BrowseAction,
	CollectionPlayButton,
	entityRoute,
	MediaCard,
	SectionHeader,
	TrackLink,
} from "#/components/media";
import { Button, buttonVariants } from "#/components/ui/button";
import { Skeleton } from "#/components/ui/skeleton";
import { discoveriesSeen } from "#/lib/api";
import { useMessages } from "#/lib/i18n";
import { cn } from "#/lib/utils";
import { usePlayer } from "#/player";
import type { Album, HomeDiscoveries, HomeEdition, MusicEntity, QueueContext, Track } from "#/shared/contracts";
import {
	entityArtwork,
	entityKey,
	entityKind,
	entitySubtitle,
	entityTitle,
	isAlbum,
	isArtist,
	isPlaylist,
	isPlaylistItem,
	isTrack,
	toTracks,
} from "#/shared/entities";
import { greetingName, nextEditionStart, partOfDay } from "#/shared/home-edition";

/**
 * One tile of the lead shelf. A tile opens what it names, exactly as a card or a row does: a song goes
 * to the release it came from and only the play button starts it, since a shelf mixes songs, albums
 * and playlists and a tile that plays on click while its neighbour navigates is two controls wearing
 * one shape. The line under the title states which of them it is, for the same reason a mixed row does.
 */
export function QuickTile({ item, queue, context }: { item: MusicEntity; queue: Track[]; context: QueueContext }) {
	const engine = usePlayer();
	const m = useMessages();
	const kind = entityKind(item, m);
	// An artist is only ever itself, and "Artist • Artist" is what naming it twice reads as.
	const subtitle = entitySubtitle(item, m);
	const content = (
		<>
			<Artwork
				src={entityArtwork(item)}
				round={isArtist(item)}
				className={cn("size-14", isArtist(item) ? "m-2 size-10" : "rounded-none")}
			/>
			<span className="flex min-w-0 flex-col px-3 text-left">
				<span className="truncate text-sm font-semibold">{entityTitle(item, m)}</span>
				<span className="text-muted-foreground truncate text-xs">
					{subtitle && subtitle !== kind ? `${kind} • ${subtitle}` : kind}
				</span>
			</span>
		</>
	);
	const className = cn(
		buttonVariants({ variant: "secondary" }),
		"h-14 w-full justify-start gap-0 overflow-hidden p-0 pr-3"
	);
	const playButton =
		"absolute top-3 left-3 size-8 rounded-full opacity-0 shadow-lg transition-opacity group-hover/tile:opacity-100 focus-visible:opacity-100";

	// Upstream names no release for some songs, and `TrackLink` renders one of those as plain text
	// rather than as a link to nowhere. The play button still plays it.
	const songTile = (track: Track) => (
		<div className="group/tile relative">
			<TrackLink track={track} className={className}>
				{content}
			</TrackLink>
			<Button
				size="icon"
				aria-label={m.common.playTitle(entityTitle(item, m))}
				className={playButton}
				onClick={() => void engine.play(track, queue, context)}
			>
				<Play fill="currentColor" />
			</Button>
		</div>
	);
	if (isPlaylistItem(item)) return songTile(item.track);
	if (isTrack(item)) return songTile(item);

	return (
		<div className="group/tile relative">
			<Link to={entityRoute(item)} params={{ id: item.id }} className={className}>
				{content}
			</Link>
			{(isAlbum(item) || isPlaylist(item)) && <CollectionPlayButton collection={item} className={playButton} />}
		</div>
	);
}

/** The line of cards every block is: one large, eight small, on two, four or six columns. */
const GRID = "grid grid-cols-2 gap-x-4 gap-y-6 @2xl:grid-cols-4 @5xl:grid-cols-6";
/** The large card fills two rows of the small ones, so its shape is theirs and not its picture's. */
const LARGE =
	"relative col-span-2 aspect-4/3 overflow-hidden rounded-xl bg-neutral-900 text-white @2xl:row-span-2 @2xl:aspect-auto";
/**
 * Over a photograph in either theme, so neither follows the theme's own colours. No `backdrop-blur`: on
 * macOS it makes Chromium change how it draws the whole window whenever something else in it moves.
 */
const ON_IMAGE = "rounded-full border-transparent bg-white/20 text-white hover:bg-white/30";

function LargeCard({
	item,
	picture,
	kicker,
	title,
	line,
	className,
	children,
}: {
	item: MusicEntity;
	picture: React.ReactNode;
	kicker?: string;
	title: React.ReactNode;
	line?: React.ReactNode;
	className?: string;
	children: React.ReactNode;
}) {
	return (
		<EntityContextMenu item={item} render={<div className={cn(LARGE, className)} />}>
			{picture}
			<div
				aria-hidden
				className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/35 via-45% to-transparent"
			/>
			<div className="absolute inset-x-0 bottom-0 flex flex-col gap-3 p-5">
				<div className="flex flex-col gap-1">
					{kicker && <p className="truncate text-xs font-medium text-white/70">{kicker}</p>}
					<h3 className="line-clamp-2 text-3xl leading-tight font-bold tracking-tight text-balance">{title}</h3>
					{line && <p className="line-clamp-1 text-sm text-white/70">{line}</p>}
				</div>
				{children}
			</div>
		</EntityContextMenu>
	);
}

const cover = (src: string | undefined) =>
	src && <img src={src} alt="" aria-hidden className="absolute inset-0 size-full object-cover" />;

function Mixes({ mixes }: { mixes: NonNullable<HomeEdition["mixes"]> }) {
	const m = useMessages();
	const [mood, setMood] = useState(mixes.supermixes[0]?.mood);
	const picked = mixes.supermixes.find((supermix) => supermix.mood === mood)?.playlist;
	if (!picked) return null;
	return (
		<section className="flex flex-col gap-4">
			<SectionHeader
				title={m.pages.home.madeForYou}
				action={
					<BrowseAction
						target={{
							label: m.pages.home.showAll,
							title: m.pages.home.madeForYou,
							browseId: "FEmusic_mixed_for_you",
							destination: "explore",
						}}
					/>
				}
			/>
			<div className="@container">
				<div className={GRID}>
					<LargeCard
						item={picked}
						title={
							<Link
								to="/playlist/$id"
								params={{ id: picked.id }}
								search={{ find: undefined }}
								className="hover:underline"
							>
								{entityTitle(picked, m)}
							</Link>
						}
						picture={
							mixes.covers.length > 2 ? (
								// Songs the mix holds, in one tint, since five covers in their own colours are five things.
								<div aria-hidden className="absolute inset-0 isolate flex">
									{mixes.covers.map((src) => (
										<img
											key={src}
											src={src}
											alt=""
											className="h-full min-w-0 flex-1 object-cover contrast-110 grayscale"
										/>
									))}
									<div className="absolute inset-0 bg-[#e0244a] mix-blend-multiply" />
								</div>
							) : (
								cover(entityArtwork(picked))
							)
						}
					>
						{mixes.supermixes.length > 1 && (
							<div role="group" aria-label={m.pages.home.supermixMood} className="flex flex-wrap gap-1.5">
								{mixes.supermixes.map((supermix) => (
									<Button
										key={supermix.mood}
										size="sm"
										variant="ghost"
										aria-pressed={supermix.mood === mood}
										onClick={() => setMood(supermix.mood)}
										className={cn(
											ON_IMAGE,
											"px-3.5 aria-pressed:bg-white aria-pressed:text-black aria-pressed:hover:bg-white/90 aria-pressed:hover:text-black"
										)}
									>
										{m.pages.home.moods[supermix.mood]}
									</Button>
								))}
							</div>
						)}
						<CollectionPlayButton collection={picked} className="size-12 rounded-full" />
					</LargeCard>
					{mixes.others.map((mix) => (
						<MediaCard key={mix.id} item={mix} />
					))}
				</div>
			</div>
		</section>
	);
}

/**
 * The page of discoveries the reader turned to, kept past the route, so Home returned to is as it was
 * left.
 */
const turnedTo = { edition: 0, page: 0 };

function Discoveries({ edition }: { edition: HomeEdition }) {
	const m = useMessages();
	const [page, setPage] = useState(turnedTo.edition === edition.id ? turnedTo.page : 0);
	const { discoveries } = edition;
	const pages = discoveries.length;
	if (!pages) return null;
	// Only the first page's: there is one of them a day.
	const today = new Date(edition.startsAt).getHours() < 18 ? m.pages.home.leadDay : m.pages.home.leadEvening;

	const turn = (to: number) => {
		Object.assign(turnedTo, { edition: edition.id, page: to });
		setPage(to);
		discoveriesSeen(to);
	};

	return (
		<section className="flex flex-col gap-4">
			<SectionHeader
				title={m.pages.home.newForYou}
				action={
					pages > 1 && (
						<div className="flex shrink-0 items-center">
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={m.pages.home.previousPage}
								onClick={() => turn((page + pages - 1) % pages)}
							>
								<ChevronLeft />
							</Button>
							{discoveries.map(({ lead }, index) => (
								<button
									key={lead.artist.id}
									type="button"
									aria-label={m.pages.home.discoveryPage(index + 1, pages)}
									aria-current={index === page ? "page" : undefined}
									onClick={() => turn(index)}
									className="group/dot flex size-6 items-center justify-center"
								>
									<span className="bg-foreground/25 group-hover/dot:bg-foreground/60 group-aria-[current=page]/dot:bg-foreground size-2 rounded-full transition-colors" />
								</button>
							))}
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={m.pages.home.nextPage}
								onClick={() => turn((page + 1) % pages)}
							>
								<ChevronRight />
							</Button>
						</div>
					)
				}
			/>
			{/* Every page in one cell, so the tallest sets the height and turning one moves nothing below. */}
			<div className="@container grid">
				{discoveries.map((set, index) => (
					<DiscoveryPage
						key={set.lead.artist.id}
						set={set}
						kicker={index === 0 ? today : undefined}
						className={cn("col-start-1 row-start-1", index !== page && "invisible")}
					/>
				))}
			</div>
		</section>
	);
}

function DiscoveryPage({
	set: { lead, songs, artists },
	kicker,
	className,
}: {
	set: HomeDiscoveries;
	kicker?: string;
	className: string;
}) {
	const m = useMessages();
	const context = { type: "home" as const, title: m.pages.home.newForYou };
	return (
		<div className={cn(GRID, className)}>
			<LargeCard
				item={lead.artist}
				kicker={kicker}
				title={
					<Link to="/artist/$id" params={{ id: lead.artist.id }} className="hover:underline">
						{lead.artist.name}
					</Link>
				}
				line={m.pages.home.closeTo(lead.near)}
				picture={cover(lead.artist.artworkUrl)}
				className="@2xl:col-start-3 @2xl:row-start-1 @5xl:col-start-5"
			>
				<div className="flex items-center gap-3">
					<CollectionPlayButton collection={lead.artist} className="size-10 rounded-full" />
					<Link
						to="/artist/$id"
						params={{ id: lead.artist.id }}
						className={cn(buttonVariants({ variant: "ghost", size: "sm" }), ON_IMAGE, "px-4 hover:text-white")}
					>
						{m.pages.home.openArtist}
					</Link>
				</div>
			</LargeCard>
			{songs.map((song) => (
				<MediaCard key={song.id} item={song} queue={songs} context={context} />
			))}
			{artists.map(({ artist, near }) => (
				<MediaCard key={artist.id} item={artist} caption={m.pages.home.closeTo(near)} />
			))}
		</div>
	);
}

function Releases({ releases: [lead, ...others] }: { releases: Album[] }) {
	const m = useMessages();
	if (!lead) return null;
	return (
		<section className="flex flex-col gap-4">
			<SectionHeader title={m.pages.home.latestReleases} />
			<div className="@container">
				<div className={GRID}>
					<LargeCard
						item={lead}
						kicker={lead.year && m.pages.home.featured(lead.year)}
						title={
							<Link to="/album/$id" params={{ id: lead.id }} search={{ track: undefined }} className="hover:underline">
								{lead.title}
							</Link>
						}
						line={<ArtistLinks artists={lead.artists} />}
						picture={cover(lead.artworkUrl)}
					>
						<CollectionPlayButton collection={lead} className="size-10 rounded-full" />
					</LargeCard>
					{others.map((album) => (
						<MediaCard key={album.id} item={album} />
					))}
				</div>
			</div>
		</section>
	);
}

// Asked rather than timed: a timer set for hours ahead stands still while the computer sleeps.
function everyHalfMinute(notify: () => void) {
	const timer = setInterval(notify, 30_000);
	return () => clearInterval(timer);
}

/**
 * The top of Home. Nothing in it but the greeting changes by itself: a new edition is offered in the corner and waits to
 * be asked for, or for the reader to leave and come back.
 */
export function HomeEditionBlocks({
	edition,
	name,
	onRenew,
}: {
	edition: HomeEdition;
	name?: string;
	onRenew: () => void;
}) {
	const m = useMessages();
	const next = nextEditionStart(edition.startsAt);
	const ended = useSyncExternalStore(everyHalfMinute, () => Date.now() >= next);
	const greeting = m.pages.home[useSyncExternalStore(everyHalfMinute, () => partOfDay(Date.now()))];
	const { shortcuts, mixes, releases } = edition;
	const queue = toTracks(shortcuts);

	return (
		<>
			<section className="flex flex-col gap-5">
				<header className="flex h-9 min-w-0 items-center justify-between gap-3">
					<h1 className="truncate text-3xl font-bold tracking-tight">
						{name ? `${greeting}, ${greetingName(name)}` : greeting}
					</h1>
					{ended && (
						<Button size="sm" onClick={onRenew}>
							<RefreshCw data-icon="inline-start" />
							{m.pages.home.newEdition}
						</Button>
					)}
				</header>
				{shortcuts.length > 0 && (
					<div className="@container">
						<div className="grid grid-cols-1 gap-2 @md:grid-cols-2 @4xl:grid-cols-4">
							{shortcuts.map((item) => (
								<QuickTile
									key={entityKey(item)}
									item={item}
									queue={queue}
									context={{ type: "home", title: m.pages.home.fromLibrary }}
								/>
							))}
						</div>
					</div>
				)}
			</section>
			{mixes && <Mixes mixes={mixes} />}
			<Discoveries edition={edition} />
			<Releases releases={releases} />
		</>
	);
}

/** An edition being composed for the first time, at the measurements it arrives in. */
export function HomeEditionSkeleton() {
	return (
		<>
			<div className="flex flex-col gap-5">
				<Skeleton className="h-9 w-64" />
				<div className="@container">
					<div className="grid grid-cols-1 gap-2 @md:grid-cols-2 @4xl:grid-cols-4">
						{Array.from({ length: 8 }, (_, index) => (
							<Skeleton key={index} className="h-14 rounded-md" />
						))}
					</div>
				</div>
			</div>
			<div className="flex flex-col gap-4">
				<Skeleton className="h-7 w-48" />
				<div className="@container">
					<div className={GRID}>
						<Skeleton className="col-span-2 aspect-4/3 rounded-xl @2xl:row-span-2 @2xl:aspect-auto" />
						{Array.from({ length: 8 }, (_, index) => (
							<div key={index} className="flex flex-col gap-3">
								<Skeleton className="aspect-square w-full rounded-lg" />
								<Skeleton className="h-4 w-3/4" />
								<Skeleton className="h-3 w-1/2" />
							</div>
						))}
					</div>
				</div>
			</div>
		</>
	);
}
