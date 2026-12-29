import { describe, expect, it } from "vitest";
import { validateAccountChoice, validateLinkedAccount, validateMusicCommand } from "./validation";

describe("validateLinkedAccount", () => {
	it("accepts a legacy browser link only when source is absent", () => {
		expect(() => validateLinkedAccount({ browser: "Chrome", profile: "Default" })).not.toThrow();
		expect(() => validateLinkedAccount({ source: null, browser: "Chrome", profile: "Default" })).toThrow(
			"Invalid linked account"
		);
	});

	it("accepts a chosen account only as a browser sign-in index", () => {
		expect(() => validateLinkedAccount({ browser: "Firefox", profile: "Default", authUser: 2 })).not.toThrow();
		for (const authUser of [-1, 10, 1.5, "1"]) {
			expect(() => validateLinkedAccount({ browser: "Firefox", profile: "Default", authUser })).toThrow();
		}
	});

	it("accepts a brand channel only as a page id a header can carry, and a link without one as before", () => {
		const link = { browser: "Firefox", profile: "Default", authUser: 1 };
		expect(() => validateLinkedAccount({ ...link, pageId: "100000000000000000001" })).not.toThrow();
		for (const pageId of ["", "12a", "1\r\nCookie: x", 7, null, "9".repeat(65)]) {
			expect(() => validateLinkedAccount({ ...link, pageId })).toThrow("Invalid linked account");
		}
	});
});

describe("validateMusicCommand", () => {
	it("accepts an empty description, which is a playlist without one", () => {
		const update = { type: "playlist-update", playlistId: "VLPLone", title: "One", description: "" };
		expect(() => validateMusicCommand(update)).not.toThrow();
		expect(() => validateMusicCommand({ ...update, title: "" })).toThrow();
		expect(() => validateMusicCommand({ ...update, description: "x".repeat(5001) })).toThrow();
	});

	it("accepts a playlist cover only as a JPEG of a sane size, or as none at all", () => {
		const cover = { type: "playlist-cover", playlistId: "VLPLone" };
		const jpeg = (length: number) => {
			const bytes = new Uint8Array(length);
			bytes.set([0xff, 0xd8, 0xff]);
			return bytes;
		};
		expect(() => validateMusicCommand(cover)).not.toThrow();
		expect(() => validateMusicCommand({ ...cover, image: jpeg(1024) })).not.toThrow();
		for (const image of [null, "data:image/jpeg;base64,", new Uint8Array(8), jpeg(4 * 1024 * 1024 + 1)]) {
			expect(() => validateMusicCommand({ ...cover, image })).toThrow("Invalid playlist cover");
		}
	});
});

describe("validateAccountChoice", () => {
	it("takes only a token of the shape main mints", () => {
		expect(() => validateAccountChoice("abcdefghijklmnopqrstuv-_")).not.toThrow();
		for (const id of [0, "0", "100000000000000000001", "abcdefghijklmnopqrstuv/+", undefined]) {
			expect(() => validateAccountChoice(id)).toThrow("Invalid account");
		}
	});
});
