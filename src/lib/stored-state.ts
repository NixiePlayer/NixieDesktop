import type { NixieBridge, PersistedState } from "#/shared/contracts";

const turns = new WeakMap<NixieBridge, Promise<void>>();

/**
 * Changes the stored state, one writer at a time. Main takes it whole, so two writers that each read it
 * before the other wrote would put back what the other changed: the playback saved every few seconds
 * could undo a setting chosen in that same moment.
 */
export function updateStoredState(bridge: NixieBridge, change: (stored: PersistedState) => PersistedState) {
	const turn = (turns.get(bridge) ?? Promise.resolve()).then(async () =>
		bridge.local.save(change(await bridge.local.load()))
	);
	turns.set(
		bridge,
		turn.then(
			() => undefined,
			() => undefined
		)
	);
	return turn;
}
