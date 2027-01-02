import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AudioEngine } from "#/lib/audio-engine";
import type { DeviceQueue, PlayerStatus } from "#/shared/contracts";

const MINUTE = 60_000;
const left: DeviceQueue = { label: "From your iPhone", queue: [], queueIndex: 0, positionSeconds: 0, startedAt: 1 };
const deviceQueue = vi.fn<() => Promise<DeviceQueue | undefined>>();
const offer = vi.fn<(queue: DeviceQueue) => void>();
let status: PlayerStatus;
let offered: string | undefined;
let focused: boolean;
let watch: () => () => void;

function focus(next: boolean) {
	focused = next;
	window.dispatchEvent(new Event(next ? "focus" : "blur"));
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(async () => {
	vi.useFakeTimers();
	vi.resetModules();
	vi.stubGlobal("window", Object.assign(new EventTarget(), { nixie: { music: { deviceQueue } } }));
	vi.stubGlobal("document", { hasFocus: () => focused });
	deviceQueue.mockReset().mockResolvedValue(undefined);
	offer.mockReset().mockImplementation((queue) => void (offered = queue.label));
	status = "paused";
	offered = undefined;
	focused = true;
	const engine = {
		start: async () => {},
		getSnapshot: () => ({ playback: { status }, offer: offered }),
		offer,
	} as unknown as AudioEngine;
	const { watchDeviceQueue } = await import("#/lib/device-queue");
	watch = () => watchDeviceQueue(engine);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it("asks at the start and offers the answer", async () => {
	deviceQueue.mockResolvedValue(left);
	watch();
	await pass(0);
	expect(offer).toHaveBeenCalledExactlyOnceWith(left);
});

it("asks again each minute while the window stays in front", async () => {
	watch();
	await pass(MINUTE - 1);
	expect(deviceQueue).toHaveBeenCalledTimes(1);
	await pass(1);
	expect(deviceQueue).toHaveBeenCalledTimes(2);
});

it("puts off a return within the minute instead of dropping it", async () => {
	watch();
	await pass(10_000);
	focus(false);
	await pass(10_000);
	focus(true);
	await pass(39_999);
	expect(deviceQueue).toHaveBeenCalledTimes(1);
	await pass(1);
	expect(deviceQueue).toHaveBeenCalledTimes(2);
});

it("asks nothing behind another window, and at once on a later return", async () => {
	watch();
	await pass(0);
	focus(false);
	await pass(5 * MINUTE);
	expect(deviceQueue).toHaveBeenCalledTimes(1);
	focus(true);
	expect(deviceQueue).toHaveBeenCalledTimes(2);
});

it("gives up after ten minutes, until the next return", async () => {
	watch();
	await pass(60 * MINUTE);
	expect(deviceQueue).toHaveBeenCalledTimes(10);
	focus(true);
	expect(deviceQueue).toHaveBeenCalledTimes(11);
});

it("does not ask while something plays here, and the ten minutes start when it stops", async () => {
	status = "playing";
	watch();
	await pass(30 * MINUTE);
	expect(deviceQueue).not.toHaveBeenCalled();
	status = "paused";
	await pass(MINUTE);
	expect(deviceQueue).toHaveBeenCalledTimes(1);
});

it("leaves a dismissed offer alone until the next return", async () => {
	deviceQueue.mockResolvedValue(left);
	watch();
	await pass(10_000);
	offered = undefined;
	await pass(5 * MINUTE);
	expect(deviceQueue).toHaveBeenCalledTimes(1);
	focus(true);
	expect(deviceQueue).toHaveBeenCalledTimes(2);
});

it("offers nothing when the question fails, and asks again later", async () => {
	deviceQueue.mockRejectedValueOnce(new Error("offline"));
	watch();
	await pass(MINUTE);
	expect(offer).not.toHaveBeenCalled();
	expect(deviceQueue).toHaveBeenCalledTimes(2);
});

it("stops when the shell goes away", async () => {
	const stop = watch();
	await pass(0);
	stop();
	await pass(5 * MINUTE);
	focus(true);
	expect(deviceQueue).toHaveBeenCalledTimes(1);
});
