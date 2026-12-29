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

});

describe("validateAccountChoice", () => {
	it("takes only a token of the shape main mints", () => {
		expect(() => validateAccountChoice("abcdefghijklmnopqrstuv-_")).not.toThrow();
		for (const id of [0, "0", "100000000000000000001", "abcdefghijklmnopqrstuv/+", undefined]) {
			expect(() => validateAccountChoice(id)).toThrow("Invalid account");
		}
	});
});
