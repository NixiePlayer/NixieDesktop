/** Square, like every cover upstream draws, and well inside the size `playlist-cover` accepts. */
const SIDE = 1024;
/** Shortest side of the copy the editor moves about: sharp when zoomed, and light enough to drag. */
const PREVIEW_SIDE = 1600;
/** A canvas much longer than this is refused by some GPUs, which only a panorama reaches. */
const PREVIEW_MAX = 8192;

export const MAX_ZOOM = 4;

export type PlaylistCover = { image: Uint8Array; preview: string };

type Size = { width: number; height: number };

/**
 * Where a picture sits under the square that becomes the cover. The unit is the side of that square, so a crop
 * means the same at any size on screen. `x` and `y` are the picture's top left corner measured from the
 * square's, and never positive. `zoom` is 1 where the picture's shortest side fills the square.
 */
export type Crop = { x: number; y: number; zoom: number };

const between = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

/** The picture's size at a zoom, in sides of the square. */
export function pictureSize({ width, height }: Size, zoom = 1): Size {
	const scale = zoom / Math.min(width, height);
	return { width: width * scale, height: height * scale };
}

/** The nearest crop that leaves no part of the square empty. */
export function clampCrop(picture: Size, crop: Crop): Crop {
	const zoom = between(crop.zoom, 1, MAX_ZOOM);
	const { width, height } = pictureSize(picture, zoom);
	return { x: between(crop.x, 1 - width, 0), y: between(crop.y, 1 - height, 0), zoom };
}

export function centredCrop(picture: Size): Crop {
	const { width, height } = pictureSize(picture);
	return { x: (1 - width) / 2, y: (1 - height) / 2, zoom: 1 };
}

/** Zooms with the part of the picture under `point` held still, as far as the edges allow. */
export function zoomCrop(picture: Size, crop: Crop, zoom: number, point = { x: 0.5, y: 0.5 }): Crop {
	const next = between(zoom, 1, MAX_ZOOM);
	const ratio = next / crop.zoom;
	return clampCrop(picture, {
		x: point.x - (point.x - crop.x) * ratio,
		y: point.y - (point.y - crop.y) * ratio,
		zoom: next,
	});
}

/** The square of the original picture a crop shows, in the picture's own pixels. */
export function cropSource(picture: Size, crop: Crop) {
	const side = Math.min(picture.width, picture.height) / crop.zoom;
	return { x: (0 - crop.x) * side, y: (0 - crop.y) * side, side };
}

/** Rejects a file Chromium cannot decode. The caller closes the bitmap. */
export function readPicture(file: File): Promise<ImageBitmap> {
	return createImageBitmap(file);
}

/** A copy of the picture small enough for the compositor to move on every frame. */
export function drawPreview(canvas: HTMLCanvasElement, picture: ImageBitmap) {
	const { width, height } = picture;
	const scale = Math.min(1, PREVIEW_SIDE / Math.min(width, height), PREVIEW_MAX / Math.max(width, height));
	canvas.width = Math.max(1, Math.round(width * scale));
	canvas.height = Math.max(1, Math.round(height * scale));
	const context = canvas.getContext("2d")!;
	context.imageSmoothingQuality = "high";
	context.drawImage(picture, 0, 0, canvas.width, canvas.height);
}

/**
 * The chosen square of a picture as the cover upstream takes, drawn again as a JPEG. That leaves behind
 * whatever the file carried beside its pixels, such as where a photo was taken.
 */
export function drawCover(picture: ImageBitmap, crop: Crop): PlaylistCover {
	const { x, y, side } = cropSource(picture, crop);
	const canvas = document.createElement("canvas");
	canvas.width = SIDE;
	canvas.height = SIDE;
	const context = canvas.getContext("2d")!;
	// A JPEG has no transparency, and what was clear would come out black.
	context.fillStyle = "#fff";
	context.fillRect(0, 0, SIDE, SIDE);
	context.imageSmoothingQuality = "high";
	context.drawImage(picture, x, y, side, side, 0, 0, SIDE, SIDE);
	const preview = canvas.toDataURL("image/jpeg", 0.9);
	const image = Uint8Array.from(atob(preview.slice(preview.indexOf(",") + 1)), (byte) => byte.charCodeAt(0));
	return { image, preview };
}
