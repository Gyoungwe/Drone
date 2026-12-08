import { createEventBus } from "@earendil-works/pi-coding-agent";
import { MODEL_SETTINGS_CHANNEL, type ModelSettingsRequest } from "@gyoungwe/drone-harness";
import { describe, expect, it } from "vitest";
import {
	answerHarnessModelSettings,
	type HarnessSettingsLatest,
	type HostModelSettings,
} from "./harness-model-settings";

function ask(bus: ReturnType<typeof createEventBus>): HostModelSettings | undefined {
	const answers: HostModelSettings[] = [];
	const request: ModelSettingsRequest = { v: 1, answer: (settings) => answers.push(settings) };
	bus.emit(MODEL_SETTINGS_CHANNEL, request);
	return answers.at(-1);
}

describe("answerHarnessModelSettings", () => {
	it("T886: a new session starts from the host's last read instead of {} (local Laya read is slow)", async () => {
		const ready: HostModelSettings = { jev: { model: "laya-local/m", apiKey: "loopback" } };
		const latest: HarnessSettingsLatest = { value: {} };
		const first = createEventBus();
		answerHarnessModelSettings(first, async () => ready, latest);
		await Promise.resolve();
		await Promise.resolve();
		expect(ask(first)).toEqual(ready);
		const pending = new Promise<HostModelSettings>(() => undefined);
		const second = createEventBus();
		answerHarnessModelSettings(second, () => pending, latest);
		expect(ask(second)).toEqual(ready);
	});

	it("keeps per-bus isolation when no shared holder is passed", () => {
		const bus = createEventBus();
		answerHarnessModelSettings(bus, () => new Promise<HostModelSettings>(() => undefined));
		expect(ask(bus)).toEqual({});
	});
});
