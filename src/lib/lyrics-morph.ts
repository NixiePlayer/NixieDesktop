import { useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

/** The panel's header and side padding: `h-14` and `px-3` in `now-panel.tsx`. */
const PANEL_HEADER = 56;
const PANEL_PADDING = 12;
const DURATION_MS = 520;
const EASING = "cubic-bezier(0.35, 0, 0.1, 1)";

const middle = (box: DOMRect) => box.top + box.height / 2;

/**
 * Grows the lyrics out of the panel over the window, and back.
 *
 * The window draws the panel's own column zoomed rather than a wider one, so the lines wrap the same in
 * both and the way between them is a scale and a move, with no word jumping to another row. The window's
 * layout is in place for the whole of it: a clip opens from the panel's box while the column travels from
 * where the panel had it. The panel's layout only comes back at the end of the way back, which is why
 * `full` outlives `expanded`. A press halfway through turns the animation round where it is.
 *
 * Lyrics the user scrolled away from the song (`following` off) keep the line they have at the top instead
 * of bringing the current one to the middle.
 *
 * `moving` is on while it runs: scrolling to a new line would pull the column off its path, so the pane
 * holds still and catches up at the end.
 */
export function useLyricsMorph(expanded: boolean, following: boolean) {
	const frame = useRef<HTMLElement>(null);
	const layer = useRef<HTMLDivElement>(null);
	const header = useRef<HTMLDivElement>(null);
	const scroller = useRef<HTMLDivElement>(null);
	const column = useRef<HTMLDivElement>(null);
	const [full, setFull] = useState(false);
	const moving = useRef(false);
	const opening = useRef(false);
	const animations = useRef<Animation[]>([]);
	/** Where the panel is scrolled to while the window has the lyrics. */
	const panelScroll = useRef(0);
	/** Read when the animation ends, by which time the render that started it is out of date. */
	const centred = useRef(following);

	useLayoutEffect(() => {
		centred.current = following;
	}, [following]);

	useLayoutEffect(() => {
		if (moving.current) {
			if (opening.current === expanded) return;
			opening.current = expanded;
			for (const animation of animations.current) animation.reverse();
			return;
		}
		if (expanded === full) return;
		if (!expanded) return animate(false);
		panelScroll.current = scroller.current?.scrollTop ?? 0;
		setFull(true);
		// `full` is only read here: following it would run this again for the layout it just asked for.
		// oxlint-disable-next-line react-hooks/exhaustive-deps
	}, [expanded]);

	useLayoutEffect(() => {
		if (full) animate(true);
	}, [full]);

	useLayoutEffect(
		() => () => {
			for (const animation of animations.current) animation.cancel();
		},
		[]
	);

	function animate(open: boolean) {
		if (!frame.current || !layer.current || !header.current || !scroller.current || !column.current) return;
		const panel = frame.current.getBoundingClientRect();
		const view = layer.current.getBoundingClientRect();
		const room = panel.height - PANEL_HEADER;
		const width = column.current.offsetWidth;
		const scale = column.current.getBoundingClientRect().width / width;
		const line = centred.current ? column.current.querySelector("[data-current]")?.getBoundingClientRect() : undefined;

		// Each side comes to rest with the current line in the middle, as it would after the next line.
		if (open) {
			if (line) scroller.current.scrollTop += middle(line) - middle(view);
			else scroller.current.scrollTop = panelScroll.current * scale;
		} else {
			const rest = line
				? (middle(line) - column.current.getBoundingClientRect().top) / scale - room / 2
				: scroller.current.scrollTop / scale;
			panelScroll.current = Math.max(0, Math.min(rest, column.current.offsetHeight - room));
		}

		const box = column.current.getBoundingClientRect();
		const x = panel.right - PANEL_PADDING - width - box.left;
		const y = panel.top + PANEL_HEADER - panelScroll.current - box.top;
		const clip = [panel.top - view.top, view.right - panel.right, view.bottom - panel.bottom, panel.left - view.left];
		// From the panel's side to the window's, and the other way round on the way back.
		const run = (element: HTMLElement, ...frames: Keyframe[]) =>
			element.animate(open ? frames : frames.reverse(), {
				duration: matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : DURATION_MS,
				easing: EASING,
				fill: "both",
			});

		moving.current = true;
		opening.current = open;
		animations.current = [
			run(
				layer.current,
				{ clipPath: `inset(${clip.map((edge) => `${edge}px`).join(" ")})` },
				{ clipPath: "inset(0px 0px 0px 0px)" }
			),
			// Lengths in a zoomed element's transform are zoomed with it.
			run(
				column.current,
				{ transform: `translate(${x / scale}px, ${y / scale}px) scale(${1 / scale})` },
				{ transform: "translate(0px, 0px) scale(1)" }
			),
			// Gone before the lines reach it. The offsets are spelled out from the end on the way back.
			run(header.current, { opacity: 1 }, { opacity: 0, offset: open ? 0.3 : 0.7 }, { opacity: 0 }),
		];
		animations.current[0]!.onfinish = settle;
	}

	function settle() {
		if (!opening.current) {
			flushSync(() => setFull(false));
			if (scroller.current) scroller.current.scrollTop = panelScroll.current;
		}
		for (const animation of animations.current) animation.cancel();
		animations.current = [];
		moving.current = false;
		if (!centred.current) return;
		column.current?.querySelector("[data-current]")?.scrollIntoView({ block: "center", behavior: "smooth" });
	}

	return { full, moving, refs: { frame, layer, header, scroller, column } };
}
