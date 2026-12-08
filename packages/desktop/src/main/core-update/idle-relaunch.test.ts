import { describe, expect, it, vi } from "vitest";
import { createIdleRelaunchController } from "./idle-relaunch";

describe("createIdleRelaunchController", () => {
	it("waits while busy or inside grace period, then triggers relaunchAndQuit exactly once when idle", () => {
		let now = 1_000_000;
		let busy = true;
		let idleSec = 0;
		let enabled = true;
		const relaunchAndQuit = vi.fn();

		const ctrl = createIdleRelaunchController({
			isEnabled: () => enabled,
			isBusy: () => busy,
			getSystemIdleSeconds: () => idleSec,
			relaunchAndQuit,
			nowMs: () => now,
			pollIntervalMs: 60_000,
			minIdleSeconds: 30,
			gracePeriodMs: 30_000,
		});

		ctrl.arm("0.39.2");
		expect(ctrl.isArmed()).toBe(true);

		// Within grace period
		now += 10_000;
		busy = false;
		idleSec = 60;
		expect(ctrl.tick()).toBe(false);
		expect(relaunchAndQuit).not.toHaveBeenCalled();

		// Past grace period, but busy
		now += 30_000;
		busy = true;
		expect(ctrl.tick()).toBe(false);

		// Not busy, but user just interacted (idleSec < 30)
		busy = false;
		idleSec = 10;
		expect(ctrl.tick()).toBe(false);

		// Preference disabled
		idleSec = 45;
		enabled = false;
		expect(ctrl.tick()).toBe(false);

		// Preference re-enabled, not busy, idle >= 30s -> triggers once
		enabled = true;
		expect(ctrl.tick()).toBe(true);
		expect(relaunchAndQuit).toHaveBeenCalledTimes(1);
		expect(ctrl.isArmed()).toBe(false);

		// Subsequent ticks never trigger again
		expect(ctrl.tick()).toBe(false);
		expect(relaunchAndQuit).toHaveBeenCalledTimes(1);
		ctrl.disarm();
	});

	it("conservatively treats isBusy() exception as busy and never interrupts", () => {
		let now = 1_000_000;
		const relaunchAndQuit = vi.fn();
		const ctrl = createIdleRelaunchController({
			isEnabled: () => true,
			isBusy: () => {
				throw new Error("probe failure");
			},
			getSystemIdleSeconds: () => 120,
			relaunchAndQuit,
			nowMs: () => now,
			pollIntervalMs: 60_000,
			minIdleSeconds: 30,
			gracePeriodMs: 30_000,
		});
		ctrl.arm("0.39.2");
		now += 60_000;
		expect(ctrl.tick()).toBe(false);
		expect(relaunchAndQuit).not.toHaveBeenCalled();
		ctrl.disarm();
	});
});

describe("createIdleRelaunchController disarm", () => {
	it("immediately clears its polling timer on disarm and stops probing", () => {
		vi.useFakeTimers();
		try {
			const isBusy = vi.fn(() => false);
			const relaunchAndQuit = vi.fn();
			const ctrl = createIdleRelaunchController({
				isEnabled: () => true,
				isBusy,
				getSystemIdleSeconds: () => 120,
				relaunchAndQuit,
				pollIntervalMs: 15_000,
				minIdleSeconds: 30,
				gracePeriodMs: 30_000,
			});
			ctrl.arm("0.39.2");
			ctrl.disarm();
			expect(ctrl.isArmed()).toBe(false);
			vi.advanceTimersByTime(120_000);
			expect(isBusy).not.toHaveBeenCalled();
			expect(relaunchAndQuit).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});
});
