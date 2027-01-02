import { Link, Outlet, useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import { Command as CommandPrimitive } from "cmdk";
import {
	ChevronLeft,
	ChevronRight,
	Compass,
	Home,
	Library,
	Link2,
	LogOut,
	PanelLeft,
	PanelLeftOpen,
	Pin,
	Play,
	Search,
	Settings,
	User,
	Users,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { heldSuggestions, queryMusic, rememberSearch } from "#/lib/api";
import { watchDeviceQueue } from "#/lib/device-queue";
import { useMessages } from "#/lib/i18n";
import { usePlaylists } from "#/lib/library";
import { type MusicLink, musicLink } from "#/lib/music-link";
import {
	currentRail,
	dragRail,
	endSqueeze,
	type Rail,
	RAIL_DEFAULT,
	RAIL_ICONS,
	RAIL_LABELS_FROM,
	setRail,
	stepRail,
	useRailMax,
	useRailOpen,
	useRailWidth,
} from "#/lib/nav-rail";
import { isMac } from "#/lib/platform";
import { swipeAbortDuration, swipeOffset, type SwipeHint, useHistoryEdges, useSwipeNavigation } from "#/lib/swipe-nav";
import { useUpdateState } from "#/lib/updates";
import { cn } from "#/lib/utils";
import { usePlayback, usePlayer } from "#/player";
import type { AuthState, MusicEntity, Track } from "#/shared/contracts";
import {
	autoPlaylist,
	entityArtwork,
	entityKey,
	entityKind,
	entitySubtitle,
	entityTitle,
	isArtist,
	isPlaylistItem,
	isTrack,
	trackAlbumId,
} from "#/shared/entities";
import { EntityContextMenu, playRadio } from "./entity-menu";
import { Artwork, entityRoute, PlayingBars } from "./media";
import { NowPanel, type PanelTab } from "./now-panel";
import { OverlayScroll } from "./overlay-scroll";
import { PlayerBar } from "./player-bar";
import { NewPlaylistDialog } from "./playlist-dialog";
import { Button } from "./ui/button";
import { CommandGroup, CommandItem, CommandList } from "./ui/command";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Kbd } from "./ui/kbd";
import { toast } from "./ui/toast";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

// Search lives in the top bar, so the rail carries Explore instead, the way YouTube Music does.
const navigation = [
	{ to: "/", label: "home", icon: Home },
	{ to: "/explore", label: "explore", icon: Compass },
	{ to: "/library", label: "library", icon: Library },
] as const;

/**
 * The rail's labels are the only width in the shell worth taking back. The Now panel is anchored to
 * the same edge the page column ends at, so floating it over the page frees nothing a reader can
 * see: it only lets what they were reading hide underneath. The labels give back real width, and are
 * only asked for it while the panel is open. The window's own minimum is wider than this, so it is
 * reached by zooming the page in.
 *
 * Collapsing the rail is a step *up* in page width, so the number is chosen to keep that step from
 * landing across one of `/settings`' own container breakpoints, which would un-stack a row or bring
 * a label back as the window gets smaller. The step ends at `width - 448 - 48` however wide the rail
 * was, since the icons are always 64px, and the narrower of those breakpoints is 512, so anything
 * from 1008px up reverses; 960 leaves it ending at 464 rather than a few pixels short of the edge. It
 * starts at 348 or more, since `railMax` holds a wide rail to its minimum by the time the window is
 * this narrow.
 */
const RAIL_LABELS = `(width >= ${RAIL_LABELS_FROM}px)`;

function useRailLabels() {
	const [wide, setWide] = useState(() => window.matchMedia(RAIL_LABELS).matches);
	useEffect(() => {
		const query = window.matchMedia(RAIL_LABELS);
		const update = () => setWide(query.matches);
		query.addEventListener("change", update);
		return () => query.removeEventListener("change", update);
	}, []);
	return wide;
}

export function AppShell({ auth, onAuthChange }: { auth: AuthState; onAuthChange: (auth: AuthState) => void }) {
	const [panel, setPanel] = useState<PanelTab | undefined>();
	const [lyricsExpanded, setLyricsExpanded] = useState(false);
	/** What the panel goes back to when the shortcut shrinks the lyrics; undefined is closed. */
	const returnPanel = useRef<PanelTab | undefined>("lyrics");
	const page = useLocation({ select: (location) => location.href });
	const searchRef = useRef<HTMLInputElement>(null);
	const squeezed = !useRailLabels() && panel !== undefined;
	const navOpen = useRailOpen(squeezed);
	const swipe = useSwipeNavigation();
	const engine = usePlayer();
	const router = useRouter();
	const navigate = useNavigate();

	const toggleNav = useCallback(() => {
		const rail = currentRail(squeezed);
		setRail({ ...rail, open: !rail.open }, squeezed);
	}, [squeezed]);

	// Here because the shell is drawn only for a signed-in account.
	useEffect(() => watchDeviceQueue(engine), [engine]);

	useEffect(() => {
		if (!squeezed) endSqueeze();
	}, [squeezed]);

	// Only the shortcut remembers where it came from: the expand button is pressed on the lyrics tab.
	useEffect(() => {
		if (!lyricsExpanded) returnPanel.current = "lyrics";
	}, [lyricsExpanded]);

	// The player bar's links and the history keys still work over the lyrics, and lead to a page under them.
	useEffect(() => setLyricsExpanded(false), [page]);

	const changePanel = (next: PanelTab | undefined) => {
		setLyricsExpanded(false);
		// Pressed over the window, the lyrics button goes back to the panel rather than closing both.
		setPanel(lyricsExpanded ? (next ?? "lyrics") : next);
	};

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			// The search accelerator is the platform's own and never both: Cmd is not a modifier a Windows
			// or Linux user reaches for, and Ctrl+K deletes to end of line in a macOS text field.
			const accelerator = isMac ? event.metaKey : event.ctrlKey;
			if (accelerator && event.key.toLowerCase() === "k") {
				event.preventDefault();
				setLyricsExpanded(false);
				searchRef.current?.focus();
				searchRef.current?.select();
				return;
			}
			if (accelerator && event.key.toLowerCase() === "b") {
				event.preventDefault();
				// Held down, it would flap.
				if (!event.repeat) toggleNav();
				return;
			}
			if (accelerator && event.key === ",") {
				event.preventDefault();
				void navigate({ to: "/settings" });
				return;
			}
			// History follows the platform's browser keys: Cmd+[ and Cmd+] on macOS, Alt+Arrow elsewhere.
			const back = isMac ? event.metaKey && event.key === "[" : event.altKey && event.key === "ArrowLeft";
			const forward = isMac ? event.metaKey && event.key === "]" : event.altKey && event.key === "ArrowRight";
			if (back || forward) {
				event.preventDefault();
				if (back) router.history.back();
				else router.history.forward();
				return;
			}
			const target = event.target as HTMLElement | null;

			if (accelerator && event.key.toLowerCase() === "l") {
				event.preventDefault();
				// Held down, it would flap.
				if (event.repeat || target?.closest('[role="dialog"], [role="alertdialog"]')) return;
				if (lyricsExpanded) {
					setPanel(returnPanel.current);
				} else {
					returnPanel.current = panel;
					setPanel("lyrics");
					// Whatever has focus is about to be covered, and the search field would keep its results open.
					(document.activeElement as HTMLElement | null)?.blur();
				}
				setLyricsExpanded(!lyricsExpanded);
				return;
			}

			// An open menu or dialog has the key first.
			if (event.key === "Escape" && !target?.closest('[role="dialog"], [role="menu"]')) setLyricsExpanded(false);

			// Next and previous are menu accelerators on macOS, and there is no menu off it, so the page
			// owns them there. A text field keeps Ctrl+Arrow, which is word navigation in one. The player
			// bar is in front of whoever pressed the key, so neither announces (the unwatched flag stays
			// false), exactly like the next and previous buttons.
			if (!isMac && event.ctrlKey && (event.key === "ArrowRight" || event.key === "ArrowLeft")) {
				const typing = target?.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target?.tagName ?? "");
				if (typing) return;
				event.preventDefault();
				if (event.key === "ArrowRight") engine.next();
				else engine.previous();
				return;
			}

			// Tab walking the chrome is not how a music app reads, so focus only moves inside a
			// dialog, where the form fields still need it and the focus trap owns the key.
			if (event.key === "Tab" && !target?.closest('[role="dialog"]')) {
				event.preventDefault();
				return;
			}
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, [engine, lyricsExpanded, navigate, panel, router, toggleNav]);

	return (
		<div className="bg-background grid h-full grid-cols-[auto_minmax(0,1fr)_auto] grid-rows-[3.5rem_minmax(0,1fr)_4.5rem]">
			<TopBar auth={auth} onAuthChange={onAuthChange} navOpen={navOpen} onToggleNav={toggleNav} searchRef={searchRef} />
			<NavRail squeezed={squeezed} panelOpen={panel !== undefined}>
				<RailItems open={navOpen} />
			</NavRail>
			{/* Clip the swipe arrow to the page column, excluding the rail and Now panel. */}
			<div className="relative min-h-0">
				<main className="h-full">
					<OverlayScroll id="main-scrollable-area" className="h-full">
						<div className="w-full px-6 py-6">
							<Outlet />
						</div>
					</OverlayScroll>
				</main>
				<SwipeArrow hint={swipe} />
			</div>
			<NowPanel
				tab={panel}
				expanded={lyricsExpanded}
				onTabChange={setPanel}
				onExpandedChange={setLyricsExpanded}
				onClose={() => setPanel(undefined)}
			/>
			<PlayerBar panel={panel} onPanelChange={changePanel} />
		</div>
	);
}

function SwipeArrow({ hint }: { hint: SwipeHint | undefined }) {
	if (!hint) return null;
	const back = hint.direction === -1;
	const offset = hint.phase === "aborting" ? 0 : swipeOffset(hint.progress);
	const duration = hint.phase === "completing" ? 200 : swipeAbortDuration(hint.progress);
	const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
	return (
		<div aria-hidden className="pointer-events-none absolute inset-0 z-40 overflow-hidden">
			<div
				className={cn("absolute top-1/2 size-24", back ? "-left-17" : "-right-17")}
				style={{
					opacity: hint.phase === "completing" ? 0 : 1,
					transform: `translateY(-50%) translateX(${(back ? 1 : -1) * offset}px)`,
					transition: reduceMotion
						? "none"
						: hint.phase === "aborting"
							? `transform ${duration}ms cubic-bezier(0.4, 0, 0.2, 1)`
							: hint.phase === "completing"
								? "opacity 200ms cubic-bezier(0.4, 0, 0.2, 1)"
								: undefined,
				}}
			>
				<div
					className="bg-primary/30 absolute top-1/2 left-1/2 rounded-full"
					style={{
						width: hint.phase === "completing" ? 96 : 80,
						height: hint.phase === "completing" ? 96 : 80,
						transform: `translate(-50%, -50%) scale(${hint.phase === "aborting" ? 0.5 : 0.5 + Math.min(1, hint.progress) * 0.5})`,
						transition:
							reduceMotion || hint.phase === "tracking"
								? undefined
								: `width ${duration}ms cubic-bezier(0.4, 0, 0.2, 1), height ${duration}ms cubic-bezier(0.4, 0, 0.2, 1), transform ${duration}ms cubic-bezier(0.4, 0, 0.2, 1)`,
					}}
				/>
				<div
					className={cn(
						"absolute left-1/2 top-1/2 flex size-10 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full shadow-[0_2px_8px_rgb(0_0_0/0.3)]",
						hint.armed ? "bg-primary text-primary-foreground" : "bg-background text-primary"
					)}
				>
					{back ? <ChevronLeft className="size-5" /> : <ChevronRight className="size-5" />}
				</div>
			</div>
		</div>
	);
}

function TopBar({
	auth,
	onAuthChange,
	navOpen,
	onToggleNav,
	searchRef,
}: {
	auth: AuthState;
	onAuthChange: (auth: AuthState) => void;
	navOpen: boolean;
	onToggleNav: () => void;
	searchRef: React.RefObject<HTMLInputElement | null>;
}) {
	const router = useRouter();
	const m = useMessages();
	const edges = useHistoryEdges();

	return (
		<header className="drag-region window-controls-inset border-border col-span-3 flex items-center gap-2 border-b">
			{/* macOS overlays its traffic lights on the hiddenInset title bar, outside the page, so they
			    cannot be measured from here and the padding is fixed. Windows and Linux draw the controls
			    into the page, and window-controls-inset clears them from whichever edge they sit on. */}
			<div className="mac:pl-20 flex flex-1 items-center gap-1">
				{/* The tip hangs over the way down to the rail, so it must not stay open under the pointer. */}
				<Tooltip disableHoverablePopup>
					<TooltipTrigger
						// For who stops on the button, not for a pointer on its way to a click.
						delay={600}
						render={
							<Button
								variant="ghost"
								size="icon-sm"
								// The ghost button paints an expanded trigger as pressed, which is a menu's look and not a rail's.
								className="not-hover:aria-expanded:bg-transparent"
								aria-label={m.shell.toggleNavigation}
								aria-expanded={navOpen}
								aria-controls="navigation-rail"
								aria-keyshortcuts={isMac ? "Meta+B" : "Control+B"}
								onClick={onToggleNav}
							/>
						}
					>
						{navOpen ? <PanelLeft /> : <PanelLeftOpen />}
					</TooltipTrigger>
					{/* No fade out: a pointer back during one reopens the tip at once, without the delay. */}
					<TooltipContent side="bottom" className="data-closed:animate-none!">
						{navOpen ? m.shell.collapseSidebar : m.shell.expandSidebar}
						<Kbd>{isMac ? "⌘B" : "Ctrl+B"}</Kbd>
					</TooltipContent>
				</Tooltip>
				<Button
					variant="ghost"
					size="icon-sm"
					aria-label={m.shell.goBack}
					disabled={!edges.back}
					onClick={() => router.history.back()}
				>
					<ChevronLeft />
				</Button>
				<Button
					variant="ghost"
					size="icon-sm"
					aria-label={m.shell.goForward}
					disabled={!edges.forward}
					onClick={() => router.history.forward()}
				>
					<ChevronRight />
				</Button>
			</div>
			<SearchField inputRef={searchRef} />
			<div className="flex flex-1 justify-end">
				<AccountMenu auth={auth} onAuthChange={onAuthChange} />
			</div>
		</header>
	);
}

function AccountMenu({ auth, onAuthChange }: { auth: AuthState; onAuthChange: (auth: AuthState) => void }) {
	const engine = usePlayer();
	const m = useMessages();
	const name = auth.accountName ?? m.shell.signedIn;
	const label = m.shell.account(name);
	// This menu is also what starts the renderer's half of the updater, since it outlives every page.
	const ready = useUpdateState().status === "ready";

	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						variant="ghost"
						size="icon"
						className="relative rounded-full"
						aria-label={ready ? `${label}, ${m.shell.updateReady}` : label}
					/>
				}
			>
				{auth.avatarUrl ? (
					<img src={auth.avatarUrl} alt="" className="size-7 rounded-full object-cover" />
				) : (
					// ponytail: no avatar until the adapter reports one, so the generic icon stands in.
					<span className="bg-muted text-muted-foreground flex size-7 items-center justify-center rounded-full">
						<User className="size-4" />
					</span>
				)}
				{/* What is left once the toast is dismissed. It leads to Settings, whose About tab holds the restart. */}
				{ready && (
					<span className="bg-primary border-background absolute top-0.5 right-0.5 size-2.5 rounded-full border-2" />
				)}
			</DropdownMenuTrigger>
			{/* Sized here rather than off the trigger, which is a round avatar: the menu would otherwise be
			    the width of that button, and every item in it would wrap at its own length. */}
			<DropdownMenuContent align="end" className="w-56">
				{/* Base UI requires GroupLabel to sit inside a Group. */}
				<DropdownMenuGroup>
					<DropdownMenuLabel>{name}</DropdownMenuLabel>
				</DropdownMenuGroup>
				<DropdownMenuSeparator />
				<DropdownMenuItem render={<Link to="/settings" />}>
					<Settings />
					{m.shell.settings}
					{ready && (
						<span className="bg-primary ml-auto size-2 rounded-full">
							<span className="sr-only">{m.shell.updateReady}</span>
						</span>
					)}
				</DropdownMenuItem>
				<DropdownMenuItem
					onClick={() =>
						void window.nixie?.auth.switchAccount().then(
							// Nothing is paused: the session goes on under the chooser, and only another account ends it.
							onAuthChange,
							() => toast.add({ title: m.shell.accountsUnavailable, type: "error" })
						)
					}
				>
					<Users />
					{m.shell.switchAccount}
				</DropdownMenuItem>
				<DropdownMenuItem
					onClick={() => {
						engine.pause();
						void window.nixie?.auth.signOut().then(onAuthChange);
					}}
				>
					<LogOut />
					{m.shell.signOut}
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/** The rail's frame. The rows are its children so that a drag, which redraws this per pixel, skips them. */
function NavRail({
	squeezed,
	panelOpen,
	children,
}: {
	squeezed: boolean;
	panelOpen: boolean;
	children: React.ReactNode;
}) {
	const open = useRailOpen(squeezed);
	const width = useRailWidth(squeezed);
	const max = useRailMax(panelOpen);
	const m = useMessages();
	const railRef = useRef<HTMLElement>(null);
	const [drag, setDrag] = useState<{ from: Rail; offset: number }>();

	return (
		<nav
			ref={railRef}
			id="navigation-rail"
			className={cn("border-border bg-sidebar relative flex border-r", !drag && "transition-[width]")}
			// The window's limit is a maximum rather than part of the width, so a resize meets it at once
			// and only the width itself animates.
			style={{ width: open ? width : RAIL_ICONS, maxWidth: max }}
		>
			{children}
			<div
				role="separator"
				aria-orientation="vertical"
				aria-label={m.shell.resizeNavigation}
				aria-controls="navigation-rail"
				aria-valuemin={RAIL_ICONS}
				aria-valuemax={max}
				aria-valuenow={open ? Math.min(width, max) : RAIL_ICONS}
				tabIndex={0}
				className={cn(
					"hover:after:bg-foreground/15 focus-visible:after:bg-foreground/15 absolute inset-y-0 -right-[5px] z-30 w-[9px] cursor-col-resize touch-none select-none after:absolute after:inset-y-0 after:left-[3px] after:w-[3px] after:transition-colors",
					// Covers the window, so the cursor holds and nothing under the pointer reacts to the drag.
					drag && "after:bg-foreground/15 before:fixed before:inset-0"
				)}
				onPointerDown={(event) => {
					if (event.button !== 0 || !railRef.current) return;
					event.currentTarget.setPointerCapture(event.pointerId);
					// Measured, since the rail may still be moving from a toggle.
					const border = railRef.current.getBoundingClientRect().right;
					setDrag({ from: currentRail(squeezed), offset: event.clientX - border });
				}}
				onPointerMove={(event) => {
					if (!drag) return;
					// A capture taken back before it took effect fires no `lostpointercapture`, and the cover
					// would then stay over the window and swallow every click.
					if (!event.currentTarget.hasPointerCapture(event.pointerId)) return setDrag(undefined);
					setRail(dragRail(drag.from, event.clientX - drag.offset, max), squeezed);
				}}
				onLostPointerCapture={() => setDrag(undefined)}
				onDoubleClick={() => setRail({ open: true, width: RAIL_DEFAULT }, squeezed)}
				onKeyDown={(event) => {
					if (event.metaKey || event.ctrlKey || event.altKey) return;
					if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
					event.preventDefault();
					setRail(stepRail(currentRail(squeezed), event.key === "ArrowRight" ? 1 : -1, max), squeezed);
				}}
			/>
		</nav>
	);
}

/** What a rail row says beside it on hover while the rail is icons. With labels the row says it itself. */
function RailTip({
	open,
	tip,
	render,
	children,
}: {
	open: boolean;
	tip: React.ReactNode;
	render: React.ReactElement;
	children: React.ReactNode;
}) {
	return (
		<Tooltip disabled={open}>
			<TooltipTrigger render={render}>{children}</TooltipTrigger>
			{/* Far enough to leave the rail's border, which is its resize handle, clear. */}
			<TooltipContent side="right" sideOffset={16} className="flex-col items-start gap-0.5">
				{tip}
			</TooltipContent>
		</Tooltip>
	);
}

function RailItems({ open }: { open: boolean }) {
	// The same list the "Save to playlist" submenu offers, so a playlist created, renamed or deleted
	// anywhere shows here without either side knowing about the other.
	const playlists = usePlaylists();
	const { playback } = usePlayback();
	const m = useMessages();

	const itemClass =
		"flex h-10 items-center gap-4 rounded-lg px-3 text-sm transition-colors hover:bg-accent data-[status=active]:bg-accent data-[status=active]:font-medium";

	// A long list has to scroll, not squeeze every row in the column to fit the window.
	return (
		<OverlayScroll className="min-w-0 flex-1" viewportClassName="flex flex-col gap-1 p-2 *:shrink-0">
			{navigation.map((item) => (
				<RailTip
					key={item.to}
					open={open}
					tip={m.shell[item.label]}
					render={<Link to={item.to} className={itemClass} aria-label={open ? undefined : m.shell[item.label]} />}
				>
					<item.icon className="size-5 shrink-0" />
					{open && <span className="truncate">{m.shell[item.label]}</span>}
				</RailTip>
			))}

			<hr className="border-border my-2" />

			<div className={cn("flex items-center gap-1", !open && "pl-2")}>
				{open && (
					<span className="text-muted-foreground min-w-0 flex-1 truncate px-3 text-xs font-medium">
						{m.common.playlists}
					</span>
				)}
				<NewPlaylistDialog />
			</div>

			{playlists.map((playlist) => {
				const title = entityTitle(playlist, m);
				// Whoever made it, or the label for the two nobody did.
				const author = playlist.author ?? autoPlaylist(playlist.id, m)?.author;
				const pin = playlist.pinned && <Pin aria-label={m.shell.pinned} className="size-3 shrink-0 fill-current" />;
				// Which row the queue came from, which is the queue's own context and not the track on it:
				// the same song sits in several playlists, and a radio or an album can be playing a song
				// this playlist also holds, so a track-id test would light the wrong row, or several. The
				// context carries the id `/playlist/$id` was opened with, which is the id this row links
				// with, so there is nothing to normalize between them.
				const playing = playback.context?.type === "playlist" &&
					playback.context.id === playlist.id &&
					playback.currentTrack && <PlayingBars paused={playback.status !== "playing"} />;
				const count = playlist.itemCount && m.common.trackCount(playlist.itemCount);
				const details = [author, count].filter(Boolean).join(" · ");
				return (
					<RailTip
						key={playlist.id}
						open={open}
						tip={
							<>
								<span className="line-clamp-3 font-medium wrap-anywhere">{title}</span>
								{(pin || details) && (
									<span className="text-background/70 flex items-center gap-1">
										{pin}
										<span className="line-clamp-2 wrap-anywhere">{details}</span>
									</span>
								)}
							</>
						}
						render={
							<EntityContextMenu
								item={playlist}
								render={
									<Link
										to="/playlist/$id"
										params={{ id: playlist.id }}
										search={{ find: undefined }}
										aria-label={open ? undefined : title}
										className={cn(itemClass, open ? "h-12 gap-3" : "h-auto p-1")}
									/>
								}
							/>
						}
					>
						{/* The icons' cover takes the row's width, which a scrollbar that is always shown narrows. Capped
						    at what it ends up with, or it would start as wide as the rail still is while that closes. */}
						<span className={cn("relative shrink-0", !open && "w-full max-w-9.75")}>
							<Artwork src={entityArtwork(playlist)} className={cn("rounded-sm", open ? "size-8" : "w-full")} />
							{!open && playing && (
								<span className="bg-background/70 absolute inset-0 flex items-center justify-center rounded-sm">
									{playing}
								</span>
							)}
						</span>
						{open && (
							<>
								<span className="flex min-w-0 flex-col">
									<span className="truncate">{title}</span>
									<span className="text-muted-foreground flex items-center gap-1 text-xs font-normal">
										{pin}
										<span className="min-w-0 truncate">{author}</span>
									</span>
								</span>
								{/* The margin is on the wrapper rather than on the bars, since `PlayingBars` takes no class. */}
								{playing && <span className="ml-auto shrink-0 pl-2">{playing}</span>}
							</>
						)}
					</RailTip>
				);
			})}
		</OverlayScroll>
	);
}

/**
 * Suggestion rows are held by trimmed query (`heldSuggestions`), so backspacing onto a query already
 * typed redraws its rows on the same keystroke instead of blanking to a round trip. Only an answer is
 * held: a rejected request never reaches the `then` that writes it, so the next keystroke asks again.
 * ponytail: a minute of life and fifty entries, no revalidation. Upstream's preview barely moves
 * inside a minute; give it a stale-while-revalidate pass if it ever reads as out of date.
 */
const suggestions = heldSuggestions;
const SUGGESTION_LIMIT = 50;
const SUGGESTION_LIFE_MS = 60_000;

/**
 * Results land in a dropdown under the input rather than behind a dialog, so the page you were
 * on stays visible. cmdk supplies the arrow-key and Enter handling; it must not filter, because
 * the rows are whatever YouTube returned for the query, not a local list.
 */
function SearchField({ inputRef }: { inputRef: React.RefObject<HTMLInputElement | null> }) {
	const engine = usePlayer();
	const navigate = useNavigate();
	const m = useMessages();
	const [draft, setDraft] = useState("");
	const [open, setOpen] = useState(false);
	const [results, setResults] = useState<MusicEntity[]>([]);

	const query = draft.trim();
	const link = musicLink(query);

	useEffect(() => {
		// A link is opened, never searched for: upstream has nothing to suggest for one.
		if (query.length < 2 || musicLink(query)) {
			setResults([]);
			return;
		}
		const held = suggestions.get(query);
		if (held && Date.now() - held.at < SUGGESTION_LIFE_MS) {
			setResults(held.items);
			return;
		}
		let current = true;
		const timer = window.setTimeout(() => {
			void queryMusic({ type: "suggestions", query }).then((page) => {
				const items = page.items.slice(0, 6);
				// Re-inserted so the Map's insertion order stays oldest first, which is what the cap evicts.
				suggestions.delete(query);
				suggestions.set(query, { at: Date.now(), items });
				const oldest = suggestions.keys().next().value;
				if (suggestions.size > SUGGESTION_LIMIT && oldest !== undefined) suggestions.delete(oldest);
				if (current) setResults(items);
			});
		}, 180);
		return () => {
			current = false;
			window.clearTimeout(timer);
		};
	}, [query]);

	const seeAll = (value: string) => {
		if (!value) return;
		setOpen(false);
		inputRef.current?.blur();
		void rememberSearch(value);
		void navigate({ to: "/search", search: { q: value, filter: "all" } });
	};

	const openEntity = (item: MusicEntity) => {
		setOpen(false);
		inputRef.current?.blur();
		void rememberSearch(query);
		if (isPlaylistItem(item) || isTrack(item)) {
			const track = isPlaylistItem(item) ? item.track : item;
			const id = trackAlbumId(track);
			if (id) void navigate({ to: "/album/$id", params: { id }, search: { track: track.id } });
			return;
		}
		void navigate({ to: entityRoute(item), params: { id: item.id } });
	};

	const openLink = (target: Exclude<MusicLink, { type: "unsupported" }>) => {
		setOpen(false);
		inputRef.current?.blur();
		if (target.type === "song") {
			void playRadio(engine, { type: "radio", id: target.id }, {}, m.shell.linkFailed);
			return;
		}
		// A link of the right shape can still name something upstream refuses (a private playlist, a
		// deleted album), and a loader that throws takes the whole shell down with it, since no route
		// below the root has an error boundary. So the page is asked for before the route is.
		// ponytail: an album or playlist link costs its page twice. Hand the answer to the route if that
		// ever shows.
		const to = target.type === "album" ? "/album/$id" : target.type === "artist" ? "/artist/$id" : "/playlist/$id";
		void queryMusic({ type: target.type, id: target.id }).then(
			() => navigate({ to, params: { id: target.id } }),
			() => toast.add({ title: m.shell.linkFailed, type: "error" })
		);
	};

	const play = (track: Track) => void engine.play(track, [track], { type: "search", title: query });

	return (
		// The generated `Command` root paints itself as a popover and clips overflow, so the raw
		// cmdk primitive is the root here and only the panel parts come from the ui module.
		<CommandPrimitive
			shouldFilter={false}
			className="relative max-w-md flex-1"
			onKeyDown={(event) => {
				if (event.key === "Escape") setOpen(false);
			}}
			onBlur={(event) => {
				if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
			}}
		>
			<div className="border-border focus-within:border-ring flex h-9 items-center gap-2 rounded-full border px-4 transition-colors">
				<Search className="text-muted-foreground size-4 shrink-0" />
				<CommandPrimitive.Input
					ref={inputRef}
					value={draft}
					onValueChange={(value) => {
						setDraft(value);
						setOpen(true);
					}}
					onFocus={() => setOpen(true)}
					placeholder={m.shell.searchPlaceholder}
					className="placeholder:text-muted-foreground flex-1 bg-transparent text-sm outline-hidden"
				/>
			</div>

			{open && query.length > 0 && (
				// Preventing the default mousedown keeps focus in the input, so the blur above does
				// not tear the panel down before a click on a row registers.
				<div
					onMouseDown={(event) => event.preventDefault()}
					className="bg-popover text-popover-foreground border-border absolute inset-x-0 top-full z-50 mt-2 overflow-hidden rounded-xl border p-1 shadow-lg"
				>
					<CommandList>
						{link && (
							<CommandItem
								value="link"
								disabled={link.type === "unsupported"}
								onSelect={() => link.type !== "unsupported" && openLink(link)}
							>
								<Link2 />
								<span className="truncate">
									{link.type === "unsupported" ? m.shell.unsupportedLink : m.shell.openLink[link.type]}
								</span>
							</CommandItem>
						)}
						{!link && (
							<CommandItem value="see-all" onSelect={() => seeAll(query)}>
								<Search />
								{/* One line whatever the query and whatever the language: the dropdown is the width of the
								    field above it, so a wrapped row is a row of a different height, and every row under it
								    moves. Italian states this in half again as many characters as English does. */}
								<span className="truncate">{m.shell.seeAllResults(query)}</span>
							</CommandItem>
						)}
						{!link && results.length > 0 && (
							<CommandGroup heading={m.shell.results}>
								{results.map((item) => {
									const track = isPlaylistItem(item) ? item.track : isTrack(item) ? item : undefined;
									return (
										<CommandItem key={entityKey(item)} value={`r:${entityKey(item)}`} onSelect={() => openEntity(item)}>
											<div className="relative shrink-0">
												<Artwork src={entityArtwork(item)} round={isArtist(item)} className="size-8 rounded-sm" />
												{track && (
													<Button
														size="icon-xs"
														aria-label={m.common.playTitle(track.title)}
														className="absolute inset-0 m-auto rounded-full opacity-0 group-hover/command-item:opacity-100 focus-visible:opacity-100"
														onClick={(event) => {
															event.stopPropagation();
															play(track);
														}}
													>
														<Play fill="currentColor" />
													</Button>
												)}
											</div>
											<span className="flex min-w-0 flex-col">
												<span className="truncate">{entityTitle(item, m)}</span>
												<span className="text-muted-foreground truncate text-xs">
													{entityKind(item, m)}
													{entitySubtitle(item, m) !== entityKind(item, m) &&
														entitySubtitle(item, m) &&
														` • ${entitySubtitle(item, m)}`}
												</span>
											</span>
										</CommandItem>
									);
								})}
							</CommandGroup>
						)}
					</CommandList>
				</div>
			)}
		</CommandPrimitive>
	);
}
