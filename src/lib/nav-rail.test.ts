import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	currentRail,
	dragRail,
	endSqueeze,
	parseRail,
	RAIL_DEFAULT,
	RAIL_LABELS_FROM,
	RAIL_MAX,
	RAIL_MIN,
	railMax,
	setRail,
	stepRail,
} from "./nav-rail";

const open = (width: number) => ({ open: true, width });
const icons = (width: number) => ({ open: false, width });

describe("railMax", () => {
	it("allows the full range when the window has room", () => {
		expect(railMax(1440, true)).toBe(RAIL_MAX);
		expect(railMax(1040, false)).toBe(RAIL_MAX);
	});

	it("never leaves the page less than the default rail does in the smallest window", () => {
		expect(railMax(1040, true)).toBe(RAIL_DEFAULT);
		expect(railMax(1140, true)).toBe(RAIL_DEFAULT + 100);
	});

	it("stops at the minimum in a window with no room at all", () => {
		expect(railMax(RAIL_LABELS_FROM, true)).toBe(RAIL_MIN);
		expect(railMax(520, true)).toBe(RAIL_MIN);
	});
});

describe("dragRail", () => {
	it("follows the pointer inside the range", () => {
		expect(dragRail(open(224), 301.4, 400)).toEqual(open(301));
	});

	it("holds the minimum down to the threshold, then keeps the width it started from", () => {
		expect(dragRail(open(300), 122, 400)).toEqual(open(RAIL_MIN));
		expect(dragRail(open(300), 121, 400)).toEqual(icons(300));
	});

	it("reopens at the pointer from icons", () => {
		expect(dragRail(icons(300), 250, 400)).toEqual(open(250));
		expect(dragRail(icons(300), 64, 400)).toEqual(icons(300));
	});

	it("does not shrink the stored width when the window is what stops the rail", () => {
		expect(dragRail(open(360), 305, 304)).toEqual(open(360));
		expect(dragRail(open(224), 500, 304)).toEqual(open(304));
		expect(dragRail(open(360), 290, 304)).toEqual(open(290));
	});
});

describe("stepRail", () => {
	it("moves by a step and stops at the limits", () => {
		expect(stepRail(open(224), 1, 400)).toEqual(open(240));
		expect(stepRail(open(395), 1, 400)).toEqual(open(400));
		expect(stepRail(open(185), -1, 400)).toEqual(open(RAIL_MIN));
	});

	it("steps from the width on screen rather than a stored one the window cannot show", () => {
		expect(stepRail(open(360), -1, 304)).toEqual(open(288));
		expect(stepRail(open(360), 1, 304)).toEqual(open(360));
	});

	it("collapses under the minimum and reopens at the kept width", () => {
		expect(stepRail(open(RAIL_MIN), -1, 400)).toEqual(icons(RAIL_MIN));
		expect(stepRail(icons(300), 1, 400)).toEqual(open(300));
		expect(stepRail(icons(300), -1, 400)).toEqual(icons(300));
	});
});

describe("parseRail", () => {
	it("falls back on anything it cannot read", () => {
		for (const stored of [null, "", "{", "null", "7", "[]", '{"open":"no","width":"300"}', '{"width":null}'])
			expect(parseRail(stored)).toEqual(open(RAIL_DEFAULT));
	});

	it("clamps the width and keeps the collapse", () => {
		expect(parseRail('{"open":false,"width":9000}')).toEqual(icons(RAIL_MAX));
		expect(parseRail('{"open":true,"width":-4}')).toEqual(open(RAIL_MIN));
		expect(parseRail('{"open":true,"width":280}')).toEqual(open(280));
	});
});

describe("the automatic collapse", () => {
	const setItem = vi.fn();

	beforeEach(() => {
		vi.stubGlobal("localStorage", { getItem: () => null, setItem });
		setRail(open(300), false);
		setItem.mockClear();
	});

	afterEach(() => {
		endSqueeze();
		vi.unstubAllGlobals();
	});

	it("shows icons without touching the choice", () => {
		expect(currentRail(true)).toEqual(icons(300));
		expect(currentRail(false)).toEqual(open(300));
	});

	it("keeps what is done during it apart, and only until it ends", () => {
		setRail(open(200), true);
		expect(currentRail(true)).toEqual(open(200));
		expect(currentRail(false)).toEqual(open(300));
		expect(setItem).not.toHaveBeenCalled();
		endSqueeze();
		expect(currentRail(true)).toEqual(icons(300));
	});

	it("persists a change made with room", () => {
		setRail(icons(300), false);
		expect(setItem).toHaveBeenCalledWith("nixie.rail", '{"open":false,"width":300}');
	});
});
