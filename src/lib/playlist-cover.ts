/** Square, like every cover upstream draws, and well inside the size `playlist-cover` accepts. */
const SIDE = 1024;

export type PlaylistCover = { image: Uint8Array; preview: string };

/**
 * A picture off the disk as the cover upstream takes: the middle square of it, drawn again as a JPEG. That
 * leaves behind whatever the file carried beside its pixels, such as where a photo was taken. Rejects a file
 * Chromium cannot decode.
 */
export async function readCover(file: File): Promise<PlaylistCover> {
	const picture = await createImageBitmap(file);
	const side = Math.min(picture.width, picture.height);
	const canvas = document.createElement("canvas");
	canvas.width = SIDE;
	canvas.height = SIDE;
	const context = canvas.getContext("2d")!;
	// A JPEG has no transparency, and what was clear would come out black.
	context.fillStyle = "#fff";
	context.fillRect(0, 0, SIDE, SIDE);
	context.imageSmoothingQuality = "high";
	context.drawImage(picture, (picture.width - side) / 2, (picture.height - side) / 2, side, side, 0, 0, SIDE, SIDE);
	picture.close();
	const preview = canvas.toDataURL("image/jpeg", 0.9);
	const image = Uint8Array.from(atob(preview.slice(preview.indexOf(",") + 1)), (byte) => byte.charCodeAt(0));
	return { image, preview };
}
