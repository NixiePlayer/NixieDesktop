import { createFileRoute, Link, useRouter } from "@tanstack/react-router";
import { Suspense, use, useEffect, useRef, useState } from "react";
import { DiagnosticReport } from "#/components/diagnostic-report";
import { HomeEditionBlocks, HomeEditionSkeleton, QuickTile } from "#/components/home-edition";
import { Artwork, BrowseAction, HorizontalRail, MediaShelf } from "#/components/media";
import { Button, buttonVariants } from "#/components/ui/button";
import { Skeleton } from "#/components/ui/skeleton";
import { accountName, heldFeeds, homeEdition, queryMusic } from "#/lib/api";
import { useMessages } from "#/lib/i18n";
import { cn } from "#/lib/utils";
import type { FeedFilter, HomeEdition, MusicEntity, Page } from "#/shared/contracts";
import {
	appendPage,
	entityArtwork,
	entityKey,
	type GrownFeed,
	homeShelves,
	shelvesUnder,
	toTracks,
} from "#/shared/entities";
import { editionStart } from "#/shared/home-edition";
import { validateMusicQuery } from "#/shared/validation";

const REFRESH_AFTER_MS = 5 * 60_000;

/**
 * What outlives a match of this page. One object and never separate variables: the router splits the
 * loader, the page and its pending state into chunks of their own, and a binding one chunk assigns
 * cannot be assigned from another.
 */
const kept: {
	/**
	 * The chips of the last feed that answered. The router keys a match on its loader deps, so tapping a
	 * chip is a whole new match that suspends the page, and a pending component is handed no data to
	 * draw the row it was just tapped in. Holding them here is what lets the row survive the fetch.
	 */
	filters?: FeedFilter[];
	/** When the feed last came off the wire, and the age worth crossing the wire again for. */
	fetchedAt: number;
	/**
	 * The slot of the edition being looked at. Anything that makes the router match again, a song liked
	 * from a card for one, works the loader's deps out afresh, and past the turn of a slot that would
	 * replace the page under the reader. So the slot on screen stays the answer until they leave or ask.
	 */
	slot?: number;
} = { fetchedAt: 0 };

/**
 * A feed fetched while the reader was on another page, waiting for them to come back to it.
 *
 * Nothing revalidates a page the router already holds (see `router.tsx`), because a loader writes
 * into the live match and the reader watches the shelves change under their pointer. So the refresh
 * lands here instead of in the cache, where it cannot touch anything on screen, and it takes the
 * held page out of the router's hands only once a whole feed is in its own: a refresh that answers
 * with nothing, or does not answer at all, costs the reader neither their feed nor a skeleton.
 *
 * It lives in `#/lib/api` beside the held mixes, so a session rebuilt for another region, another
 * Restricted Mode or another account drops every page the router does not hold in one call.
 */

type Feed = Page<MusicEntity> & { failed?: boolean };

/**
 * Upstream's own feed. Never rejects: no route below the root has an error boundary, so a rejection
 * would take the whole shell down over a feed. An empty page renders the empty state instead.
 */
async function homeFeed(chip: string | undefined): Promise<Feed> {
	// A feed refreshed in the background is taken rather than asked for again, which is what makes
	// coming back both instant and current. Only the unfiltered feed is ever refreshed: it is the one
	// the rail returns to, since its link carries no chip.
	const held = chip ? undefined : heldFeeds.home;
	if (held) heldFeeds.home = undefined;
	const page =
		held ?? (await queryMusic({ type: "home", filter: chip }).catch((): Feed => ({ items: [], failed: true })));
	// Held for the pending state, which is a match of its own and so has no loader data at all.
	if (page.filters?.length) kept.filters = page.filters;
	kept.fetchedAt = Date.now();
	return page;
}

export const Route = createFileRoute("/")({
	validateSearch: (search: Record<string, unknown>) => {
		// The chip is a token main minted, meaningless anywhere else, so the same validator guards it
		// on both sides of the bridge. A token from a previous run degrades to the unfiltered feed.
		const query = { type: "home" as const, filter: search.chip };
		validateMusicQuery(query);
		return { chip: query.filter };
	},
	// The slot of the day is part of what the page is, so Home opened in a later one is another match and
	// loads its own edition, and one returned to in the same slot is found exactly as it was left.
	loaderDeps: ({ search: { chip } }) => ({ chip, slot: chip ? undefined : (kept.slot ?? editionStart(Date.now())) }),
	loader: async ({ deps: { chip } }) => {
		const feed = homeFeed(chip);
		// An edition is on disk, so the page does not wait for the feed it is drawn above. A filtered feed
		// has none, and without one the feed is the page.
		const [edition, name] = chip ? [] : await Promise.all([homeEdition(), accountName()]);
		return { edition, name, feed: edition ? feed : await feed };
	},
	// Tapping a chip is a filter, not a navigation: at the global 0ms a cached feed still blinks the
	// shelves under the row out and back before it arrives.
	pendingMs: 150,
	pendingComponent: HomePending,
	component: HomePage,
});

function HomeChips({ filters, selected }: { filters: FeedFilter[]; selected?: string }) {
	const m = useMessages();
	if (!filters.length) return null;
	return (
		<HorizontalRail
			title={m.pages.home.filters}
			itemCount={filters.length}
			layoutKey={selected ?? ""}
			compact
			className="-mx-1 flex scroll-px-1 gap-2 px-1 py-1"
		>
			{filters.map((filter) => {
				// The chip a filtered feed already answers has no token of its own, so it is the one
				// that clears back to the unfiltered feed.
				const active = filter.selected || (filter.token !== undefined && filter.token === selected);
				return (
					<Link
						key={filter.label}
						to="/"
						search={{ chip: active ? undefined : filter.token }}
						replace
						// Every chip is a whole feed, so preloading on hover browses upstream once per
						// chip the pointer crosses.
						preload={false}
						aria-current={active ? "true" : undefined}
						className={cn(
							buttonVariants({ variant: active ? "default" : "secondary", size: "sm" }),
							"shrink-0 snap-start rounded-full px-4"
						)}
					>
						{filter.label}
					</Link>
				);
			})}
		</HorizontalRail>
	);
}

function HomeShelfSkeleton() {
	return (
		<div className="flex flex-col gap-4">
			<Skeleton className="h-7 w-48" />
			<div className="flex gap-4 overflow-hidden">
				{Array.from({ length: 6 }, (_, index) => (
					<div key={index} className="flex w-[calc((100%_-_5rem)/6)] min-w-40 shrink-0 flex-col gap-3">
						<Skeleton className="aspect-square w-full rounded-lg" />
						<Skeleton className="h-4 w-3/4" />
						<Skeleton className="h-3 w-1/2" />
					</div>
				))}
			</div>
		</div>
	);
}

/**
 * Home's own pending state. The global one is a grid, and this page is rails, so it would resolve
 * into a layout nothing about it predicted.
 *
 * The chips row is the one part of it that is not a skeleton: replacing what the reader just tapped
 * with a placeholder of itself reads as the tap having thrown the filter away, and it leaves nowhere
 * to tap next until the feed lands. So the held row is rendered live, already lit on the chip being
 * fetched, which the pending match's own search states. Their `selected` flag is dropped because it
 * belongs to the feed being replaced, and it is what the row falls back to once nothing is being
 * filtered at all. Only the first arrival has no row to hold, and there the chip widths vary because
 * seven identical pills read as a broken progress bar rather than as chips.
 */
function HomePending() {
	const { chip } = Route.useSearch();
	return (
		<div className="flex flex-col gap-10">
			<ChipsPending chip={chip} />
			{chip ? (
				<div className="flex flex-col gap-5">
					<div className="flex items-center gap-3">
						<Skeleton className="size-12 rounded-full" />
						<Skeleton className="h-8 w-64" />
					</div>
					<div className="@container">
						<div className="grid grid-cols-1 gap-2 @md:grid-cols-2 @2xl:grid-cols-3">
							{Array.from({ length: 6 }, (_, index) => (
								<Skeleton key={index} className="h-14 rounded-md" />
							))}
						</div>
					</div>
				</div>
			) : (
				<HomeEditionSkeleton />
			)}
			<HomeShelfSkeleton />
			<HomeShelfSkeleton />
		</div>
	);
}

function ChipsPending({ chip }: { chip?: string }) {
	if (kept.filters)
		return <HomeChips filters={kept.filters.map((filter) => ({ ...filter, selected: false }))} selected={chip} />;
	return (
		// As tall as the row it stands for, which pads its chips for their focus rings.
		<div className="flex gap-2 py-1">
			{Array.from({ length: 7 }, (_, index) => (
				<Skeleton key={index} className={cn("h-8 rounded-full", index % 3 === 0 ? "w-28" : "w-20")} />
			))}
		</div>
	);
}

/** A feed that may still be on its way, which the nearest `Suspense` stands in for until it lands. */
const landed = (feed: Feed | Promise<Feed>) => (feed instanceof Promise ? use(feed) : feed);

function FeedChips({ feed }: { feed: Feed | Promise<Feed> }) {
	const { filters } = landed(feed);
	return <HomeChips filters={filters ?? []} />;
}

function HomePage() {
	const { edition, name, feed } = Route.useLoaderData();
	const { slot } = Route.useLoaderDeps();
	const router = useRouter();
	const m = useMessages();

	useEffect(() => {
		kept.slot = slot;
		return () => {
			kept.slot = undefined;
		};
	}, [slot]);

	// The refresh runs on the way out, which is the only time a new feed can arrive without anything
	// moving on screen. Leaving is told from unmounting for another reason by where the router now is:
	// signing out takes the shell down without going anywhere, and a chip is a search change on a page
	// that stays put.
	useEffect(
		() => () => {
			if (router.state.location.pathname === "/" || Date.now() - kept.fetchedAt < REFRESH_AFTER_MS) return;
			void queryMusic({ type: "home" })
				.then((next) => {
					if (!homeShelves(next, true, m).length) return;
					heldFeeds.home = next;
					kept.fetchedAt = Date.now();
					// The page the router holds is what it would answer with, so it has to go for the loader
					// to run again and find the warm one. Only cached pages are dropped, never a live match.
					router.clearCache({ filter: (match) => match.routeId === "/" });
				})
				.catch(() => undefined);
		},
		[router, m]
	);

	if (!edition) return <HomeFeed feed={feed} />;
	const wash = edition.shortcuts[0] ?? edition.mixes?.others[0];
	return (
		<HomeFrame wash={wash && entityArtwork(wash)}>
			<Suspense fallback={<ChipsPending />}>
				<FeedChips feed={feed} />
			</Suspense>
			<HomeEditionBlocks
				key={edition.id}
				edition={edition}
				name={name}
				onRenew={() => {
					kept.slot = undefined;
					document.getElementById("main-scrollable-area")?.scrollTo({ top: 0 });
					void router.invalidate({ filter: (match) => match.routeId === "/" });
				}}
			/>
			<Suspense fallback={<HomeShelfSkeleton />}>
				<HomeFeed key={edition.id} feed={feed} edition={edition} />
			</Suspense>
		</HomeFrame>
	);
}

// The shell pads the outlet, so the wash is bled back out to both edges and the content padded back in:
// inset to that padding it left a strip of bare background down either side.
function HomeFrame({ wash, children }: { wash?: string; children: React.ReactNode }) {
	return (
		<div className="relative isolate -mx-6 -mt-6 overflow-hidden px-6 pt-6">
			{wash && (
				<img
					src={wash}
					alt=""
					aria-hidden
					className="pointer-events-none absolute inset-x-0 top-0 h-72 w-full [mask-image:linear-gradient(to_bottom,black,transparent)] object-cover opacity-20 blur-3xl"
				/>
			)}
			<div className="relative flex flex-col gap-10">{children}</div>
		</div>
	);
}

/** Upstream's own feed: the whole page when there is no edition, and the rest of it when there is one. */
function HomeFeed({ feed: source, edition }: { feed: Feed | Promise<Feed>; edition?: HomeEdition }) {
	const page = landed(source);
	const { chip } = Route.useSearch();
	const router = useRouter();
	const m = useMessages();
	const pinned = !edition;
	const key = chip ?? "";
	const [grown, setGrown] = useState<GrownFeed>();
	const [loading, setLoading] = useState(false);
	const inFlight = useRef(false);
	const sentinel = useRef<HTMLDivElement>(null);

	// Derived, not reset in an effect: `/` takes no params, so a chip change never remounts the route,
	// and on a cache hit there is no pending phase either. Without this the pages grown under one chip
	// would render under the next one.
	const feed = grown?.key === key ? grown : undefined;
	const grownShelves = feed?.shelves ?? [];
	const available = edition
		? shelvesUnder(edition, [...(page.sections ?? []), ...grownShelves])
		: [...homeShelves(page, true, m), ...grownShelves];
	const next = feed ? feed.next : page.continuation;
	const first = available[0];

	useEffect(() => {
		const target = sentinel.current;
		const root = document.getElementById("main-scrollable-area");
		if (!target || !root || !next) return;
		const load = async () => {
			// A ref, not state: the observer can deliver a second crossing before React commits, and
			// the token behind a page is spent by the request that reads it.
			if (inFlight.current) return;
			inFlight.current = true;
			setLoading(true);
			const more = await queryMusic({ type: "home", continuation: next }).catch(() => undefined);
			setGrown((state) => appendPage(state, key, more, m, pinned));
			inFlight.current = false;
			setLoading(false);
		};
		// The scroll container is the shell's page scroller, not the viewport, which also holds the top
		// bar and the player bar and so measures a margin from the wrong edges.
		const observer = new IntersectionObserver(
			(entries) => entries.some((entry) => entry.isIntersecting) && void load(),
			{
				root,
				rootMargin: "800px 0px",
			}
		);
		observer.observe(target);
		return () => observer.disconnect();
	}, [next, key, m, pinned]);

	const shelves = (promoted = 0) => (
		<div className="flex flex-col gap-10">
			{available.map((section, index) => (
				<MediaShelf
					key={`${section.title}-${index}`}
					title={section.title}
					strapline={section.strapline}
					artworkUrl={section.artworkUrl}
					itemsPerColumn={section.itemsPerColumn}
					layout={section.layout}
					items={index === 0 ? section.items.slice(promoted) : section.items}
					queue={toTracks(section.items)}
					context={{ type: "home", title: section.title }}
					showHeader={!promoted || index !== 0}
					headerAction={<BrowseAction target={section.more} />}
				/>
			))}
			{loading && <HomeShelfSkeleton />}
			{next && <div ref={sentinel} aria-hidden className="h-px" />}
		</div>
	);
	// A feed that failed or holds nothing more costs the edition above it nothing.
	if (edition) return shelves();

	if (!first)
		return (
			<div className="flex flex-col items-start gap-4">
				<p role={"failed" in page ? "alert" : undefined} className="text-muted-foreground text-sm">
					{"failed" in page ? m.common.diagnostics.loadFailed : m.pages.home.empty}
				</p>
				<div className="flex flex-wrap gap-2">
					<Button
						variant="outline"
						size="sm"
						onClick={() => void router.invalidate({ filter: (match) => match.routeId === "/" })}
					>
						{m.common.tryAgain}
					</Button>
					<DiagnosticReport />
				</div>
			</div>
		);

	const promoted = first.items.slice(0, 6);
	const firstQueue = toTracks(first.items);
	const firstContext = { type: "home" as const, title: first.title };

	return (
		<HomeFrame wash={promoted[0] && entityArtwork(promoted[0])}>
			{page.filters?.length ? <HomeChips filters={page.filters} selected={chip} /> : null}
			<section className="flex flex-col gap-5">
				<header className="flex min-w-0 items-center gap-3">
					{first.artworkUrl && <Artwork src={first.artworkUrl} round className="size-12" />}
					<div className="min-w-0 flex-1">
						{first.strapline && <p className="text-muted-foreground truncate text-sm font-medium">{first.strapline}</p>}
						<h1 className="truncate text-3xl font-bold tracking-tight">{first.title}</h1>
					</div>
					{/* The first shelf renders without a header of its own, so this is where its More lives. */}
					<BrowseAction target={first.more} />
				</header>
				<div className="@container">
					<div className="grid grid-cols-1 gap-2 @md:grid-cols-2 @2xl:grid-cols-3">
						{promoted.map((item, index) => (
							<QuickTile key={`${entityKey(item)}-${index}`} item={item} queue={firstQueue} context={firstContext} />
						))}
					</div>
				</div>
			</section>
			{shelves(promoted.length)}
		</HomeFrame>
	);
}
