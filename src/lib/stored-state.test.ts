import { expect, it } from "vitest";
import { updateStoredState } from "#/lib/stored-state";
import type { NixieBridge, PersistedState } from "#/shared/contracts";
import { defaultState } from "#/shared/defaults";

function store() {
	let stored = defaultState();
	let failing = false;
	const wait = () => new Promise((done) => setTimeout(done, 1));
	const local = {
		load: async () => {
			await wait();
			return structuredClone(stored);
		},
		save: async (state: PersistedState) => {
			await wait();
			if (failing) throw new Error("refused");
			stored = state;
		},
	};
	return {
		bridge: { local } as unknown as NixieBridge,
		read: () => stored,
		fail: (value: boolean) => (failing = value),
	};
}

it("keeps both of two changes made at once", async () => {
	const { bridge, read } = store();
	await Promise.all([
		updateStoredState(bridge, (state) => ({ ...state, settings: { ...state.settings, normalization: "quiet" } })),
		updateStoredState(bridge, (state) => ({ ...state, playback: { ...state.playback, positionSeconds: 42 } })),
	]);
	expect(read()).toMatchObject({ settings: { normalization: "quiet" }, playback: { positionSeconds: 42 } });
});

it("tells the writer of a refused save, and lets the next one through", async () => {
	const { bridge, read, fail } = store();
	fail(true);
	await expect(updateStoredState(bridge, (state) => state)).rejects.toThrow("refused");
	fail(false);
	await updateStoredState(bridge, (state) => ({ ...state, recentSearches: ["a"] }));
	expect(read().recentSearches).toEqual(["a"]);
});
