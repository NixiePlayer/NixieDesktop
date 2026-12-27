import { useSyncExternalStore } from "react";

/** `width` is the expanded width, kept while the rail is icons so that opening it again restores it. */
export interface Rail {
	open: boolean;
	width: number;
}

export const RAIL_ICONS = 64;
export const RAIL_MIN = 180;
export const RAIL_DEFAULT = 224;
export const RAIL_MAX = 400;
/** Halfway between the icons and the narrowest labels, so the jump is the same size either way. */
const SNAP_BELOW = (RAIL_ICONS + RAIL_MIN) / 2;
const STEP = 16;

/** The Now panel's own `w-96`. */
const PANEL = 384;
/** With the Now panel open, the window width under which the rail falls back to icons on its own. */
export const RAIL_LABELS_FROM = 960;
/** `minWidth` in `electron/main.ts`. */
const WINDOW_MIN = 1040;
/**
 * What the default rail and the Now panel leave the page column in the smallest window. No wider rail
 * may leave it less: `/library` already scrolls sideways a few pixels under this.
 */
const PAGE_MIN = WINDOW_MIN - PANEL - RAIL_DEFAULT;

/** The widest the rail may be drawn in this window. The stored width can be larger, and waits. */
export function railMax(viewport: number, panelOpen: boolean): number {
	return Math.min(RAIL_MAX, Math.max(RAIL_MIN, viewport - (panelOpen ? PANEL : 0) - PAGE_MIN));
}

/** Pushing against the window's own limit is not a request for a narrower rail than the stored one. */
function sized(from: Rail, width: number, max: number): Rail {
	return { open: true, width: width >= max ? Math.max(from.width, max) : Math.max(RAIL_MIN, Math.round(width)) };
}

/** `from` is the rail as the gesture found it, which is what a drag down to icons leaves to restore. */
export function dragRail(from: Rail, width: number, max: number): Rail {
	return width < SNAP_BELOW ? { ...from, open: false } : sized(from, width, max);
}

export function stepRail(from: Rail, direction: -1 | 1, max: number): Rail {
	if (!from.open) return { ...from, open: direction === 1 };
	const shown = Math.min(from.width, max);
	if (direction === -1 && shown <= RAIL_MIN) return { ...from, open: false };
	return sized(from, shown + direction * STEP, max);
}

export function parseRail(stored: string | null): Rail {
	const fallback = { open: true, width: RAIL_DEFAULT };
	try {
		const value: unknown = JSON.parse(stored ?? "null");
		if (typeof value !== "object" || value === null) return fallback;
		const { open, width } = value as Partial<Record<keyof Rail, unknown>>;
		return {
			open: typeof open === "boolean" ? open : fallback.open,
			width:
				typeof width === "number" && Number.isFinite(width)
					? Math.min(RAIL_MAX, Math.max(RAIL_MIN, Math.round(width)))
					: fallback.width,
		};
	} catch {
		return fallback;
	}
}

/**
 * Only the renderer reads this, so `localStorage` is its one home rather than a mirror of the state
 * file: it answers synchronously, which is what draws the first frame at the right width.
 */
const KEY = "nixie.rail";

function stored(): string | null {
	try {
		return localStorage.getItem(KEY);
	} catch {
		return null;
	}
}

let saved = parseRail(stored());
/** What the user did to the rail while the window was too tight for labels. Never written to disk. */
let squeezedRail: Rail | undefined;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => void listeners.delete(listener);
}

/**
 * `squeezed` is the automatic collapse. It starts from icons, and whatever the user does about it
 * lasts as long as it does, so making room again always brings back the rail they had chosen.
 */
export function currentRail(squeezed: boolean): Rail {
	return squeezed ? (squeezedRail ?? { ...saved, open: false }) : saved;
}

export function setRail(next: Rail, squeezed: boolean) {
	const current = currentRail(squeezed);
	if (next.open === current.open && next.width === current.width) return;
	if (squeezed) squeezedRail = next;
	else {
		saved = next;
		try {
			localStorage.setItem(KEY, JSON.stringify(next));
		} catch {
			// A storage that refuses the write only costs the next launch its width.
		}
	}
	for (const listener of listeners) listener();
}

/** The next squeeze starts from icons again. Nothing on screen reads this once there is room. */
export function endSqueeze() {
	squeezedRail = undefined;
}

// Read apart, so the shell redraws when the labels come and go and only the rail's frame on every
// pixel of a drag.
export const useRailOpen = (squeezed: boolean) => useSyncExternalStore(subscribe, () => currentRail(squeezed).open);
export const useRailWidth = (squeezed: boolean) => useSyncExternalStore(subscribe, () => currentRail(squeezed).width);

function subscribeResize(listener: () => void) {
	window.addEventListener("resize", listener);
	return () => window.removeEventListener("resize", listener);
}

export const useRailMax = (panelOpen: boolean) =>
	useSyncExternalStore(subscribeResize, () => railMax(window.innerWidth, panelOpen));
