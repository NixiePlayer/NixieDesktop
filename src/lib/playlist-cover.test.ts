import { describe, expect, it } from "vitest";
import { centredCrop, clampCrop, cropSource, MAX_ZOOM, pictureSize, zoomCrop } from "./playlist-cover";

const landscape = { width: 3000, height: 1500 };
const portrait = { width: 1000, height: 4000 };
const square = { width: 2000, height: 2000 };
const tiny = { width: 40, height: 20 };

describe("centredCrop", () => {
	it("takes the middle square of a picture, whatever its shape or size", () => {
		expect(cropSource(landscape, centredCrop(landscape))).toEqual({ x: 750, y: 0, side: 1500 });
		expect(cropSource(portrait, centredCrop(portrait))).toEqual({ x: 0, y: 1500, side: 1000 });
		expect(cropSource(square, centredCrop(square))).toEqual({ x: 0, y: 0, side: 2000 });
		expect(cropSource(tiny, centredCrop(tiny))).toEqual({ x: 10, y: 0, side: 20 });
	});
});

describe("pictureSize", () => {
	it("covers the square with the shortest side", () => {
		expect(pictureSize(landscape)).toEqual({ width: 2, height: 1 });
		expect(pictureSize(portrait, 2)).toEqual({ width: 2, height: 8 });
		expect(pictureSize(tiny)).toEqual({ width: 2, height: 1 });
	});
});

describe("clampCrop", () => {
	it("stops the picture at each edge of the square", () => {
		expect(clampCrop(landscape, { x: 0.4, y: 0.4, zoom: 1 })).toEqual({ x: 0, y: 0, zoom: 1 });
		expect(clampCrop(landscape, { x: -9, y: -9, zoom: 1 })).toEqual({ x: -1, y: 0, zoom: 1 });
		expect(clampCrop(portrait, { x: -9, y: -9, zoom: 2 })).toEqual({ x: -1, y: -7, zoom: 2 });
	});

	it("leaves a square picture nowhere to go until it is zoomed", () => {
		expect(clampCrop(square, { x: -0.5, y: 0.5, zoom: 1 })).toEqual({ x: 0, y: 0, zoom: 1 });
		expect(clampCrop(square, { x: -0.5, y: -0.5, zoom: 2 })).toEqual({ x: -0.5, y: -0.5, zoom: 2 });
	});

	it("bounds the zoom", () => {
		expect(clampCrop(square, { x: 0, y: 0, zoom: 0.2 }).zoom).toBe(1);
		expect(clampCrop(square, { x: 0, y: 0, zoom: 99 }).zoom).toBe(MAX_ZOOM);
	});
});

describe("zoomCrop", () => {
	const under = (crop: { x: number; y: number; zoom: number }, point: { x: number; y: number }) => ({
		x: (point.x - crop.x) / crop.zoom,
		y: (point.y - crop.y) / crop.zoom,
	});

	it("keeps the part under the pointer where it is", () => {
		const point = { x: 0.2, y: 0.7 };
		const before = centredCrop(landscape);
		const after = zoomCrop(landscape, before, 2.5, point);
		expect(after.zoom).toBe(2.5);
		expect(under(after, point).x).toBeCloseTo(under(before, point).x);
		expect(under(after, point).y).toBeCloseTo(under(before, point).y);
	});

	it("does not drift once the zoom is at its limit", () => {
		const most = zoomCrop(square, centredCrop(square), MAX_ZOOM, { x: 0.3, y: 0.3 });
		const again = zoomCrop(square, most, MAX_ZOOM * 2, { x: 0.9, y: 0.9 });
		expect(again.zoom).toBe(MAX_ZOOM);
		expect(again.x).toBeCloseTo(most.x);
		expect(again.y).toBeCloseTo(most.y);
	});

	it("pulls the picture back over the square on the way out", () => {
		const corner = clampCrop(landscape, { x: -99, y: -99, zoom: 4 });
		expect(zoomCrop(landscape, corner, 1, { x: 0, y: 0 })).toEqual({ x: -1, y: 0, zoom: 1 });
	});
});

describe("cropSource", () => {
	it("reaches the picture's far corner and no further", () => {
		const { x, y, side } = cropSource(landscape, clampCrop(landscape, { x: -99, y: -99, zoom: 3 }));
		expect(side).toBe(500);
		expect(x + side).toBeCloseTo(landscape.width);
		expect(y + side).toBeCloseTo(landscape.height);
	});
});
