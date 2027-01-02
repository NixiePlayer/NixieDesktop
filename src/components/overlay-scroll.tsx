import { ScrollArea } from "@base-ui/react/scroll-area";
import type { KeyboardEvent, ReactNode, Ref } from "react";
import { isMac } from "#/lib/platform";
import { cn } from "#/lib/utils";
import { ScrollBar } from "./ui/scroll-area";

const SCROLL_KEYS: Record<string, -1 | 1> = {
	ArrowUp: -1,
	PageUp: -1,
	Home: -1,
	ArrowDown: 1,
	PageDown: 1,
	End: 1,
};

/** Which way a key scrolls, 0 for none. Space scrolls from the scroller itself, and presses a button inside it. */
function keyDirection({ key, shiftKey, target, currentTarget }: KeyboardEvent): number {
	if (key === " " && target === currentTarget) return shiftKey ? -1 : 1;
	return SCROLL_KEYS[key] ?? 0;
}

function hasRoom(view: HTMLElement, direction: number): boolean {
	if (direction < 0) return view.scrollTop > 0;
	// Fractional scroll positions can rest just short of the end.
	return direction > 0 && view.scrollHeight - view.clientHeight - view.scrollTop >= 1;
}

/**
 * A vertical scroller whose bar floats over the content, takes no width and shows only while the user
 * scrolls, drags it or points at it, the way macOS draws every scrollbar and Spotify draws its own.
 *
 * macOS keeps its native overlay bar, so there this is two plain elements. Windows and Linux get Base
 * UI's scroll area: the element still scrolls natively (wheel, keys, touchpad, scroll restoration all
 * see an ordinary scroller), only the native bar is hidden and a drawn one sits over it. Chromium's own
 * `OverlayScrollbar` feature, asked for in `electron/main.ts`, cannot be relied on for this: on Windows
 * it follows the "Always show scrollbars" accessibility setting and falls back to the classic gutter.
 *
 * Base UI marks the bar `data-scrolling` only for user-driven scrolls, so the lyrics following the song
 * do not flash it. macOS flashes its native bar for any scroll, whoever made it, so a scroller that the
 * app moves by itself asks for the drawn bar there too, with `drawn`.
 *
 * `onUserScroll` hears those same scrolls, and only from the drawn bar's side: a native one stays silent.
 *
 * `className` sizes the outer box; `viewportClassName` styles the scrolling element,
 * which is also what `id` and `viewportRef` land on.
 */
export function OverlayScroll({
	id,
	className,
	viewportClassName,
	viewportRef,
	drawn = !isMac,
	onUserScroll,
	children,
}: {
	id?: string;
	className?: string;
	viewportClassName?: string;
	viewportRef?: Ref<HTMLDivElement>;
	drawn?: boolean;
	onUserScroll?: () => void;
	children: ReactNode;
}) {
	if (!drawn) {
		return (
			<div className={cn("relative", className)}>
				<div id={id} ref={viewportRef} className={cn("size-full overflow-y-auto", viewportClassName)}>
					{children}
				</div>
			</div>
		);
	}

	return (
		<ScrollArea.Root className={cn("relative", className)}>
			{/* Base UI also counts a pointer that merely moved over the viewport as the user scrolling, until
			    the next scroll comes to rest, so the first lyric line after the mouse crossed the panel, or
			    the router's scroll to top after a click, would flash the bar. Wheel, keys, touch and the
			    thumb drag stay user scrolls; middle-click autoscroll is the one gesture this stops showing.
			    A wheel or a key that moves nothing is held back for the same reason. */}
			<ScrollArea.Viewport
				id={id}
				ref={viewportRef}
				className={cn("size-full outline-none", viewportClassName)}
				onPointerEnter={(event) => event.preventBaseUIHandler()}
				onPointerMove={(event) => event.preventBaseUIHandler()}
				onWheel={(event) => {
					// A pinch is a wheel with Ctrl, and a sideways swipe drifts a little up or down.
					const scrolls = !event.ctrlKey && Math.abs(event.deltaY) > Math.abs(event.deltaX);
					if (!scrolls || !hasRoom(event.currentTarget, event.deltaY)) event.preventBaseUIHandler();
					else onUserScroll?.();
				}}
				onKeyDown={(event) => {
					if (!hasRoom(event.currentTarget, keyDirection(event))) event.preventBaseUIHandler();
					else onUserScroll?.();
				}}
				onTouchMove={onUserScroll}
			>
				{children}
			</ScrollArea.Viewport>
			<ScrollBar
				onPointerDown={onUserScroll}
				onWheel={onUserScroll}
				className="**:data-[slot=scroll-area-thumb]:bg-foreground/25 hover:**:data-[slot=scroll-area-thumb]:bg-foreground/40 z-30 opacity-0 transition-opacity duration-500 hover:opacity-100 hover:duration-150 data-scrolling:opacity-100 data-scrolling:duration-150"
			/>
		</ScrollArea.Root>
	);
}
