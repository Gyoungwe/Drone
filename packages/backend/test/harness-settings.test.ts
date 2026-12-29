import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { channelConfigFile, evapConfigFile } from "@gyoungwe/drone-contracts";
import { expect, it } from "vitest";
import {
	readChannelWatchEnabled,
	readCompactionMaxTriggerTokens,
	readContextManagerMode,
	writeChannelWatchEnabled,
	writeCompactionMaxTriggerTokens,
	writeContextManagerMode,
} from "../src/settings/harness";

it("reads legacy flags, writes private settings only, and refuses corrupted data", () => {
	const dir = mkdtempSync(join(tmpdir(), "harness-flags-"));
	try {
		const shared = join(dir, "settings.json");
		const raw = JSON.stringify({ channelWatchEnabled: false, contextEvaporation: { enabled: false } });
		writeFileSync(shared, raw);
		expect(readChannelWatchEnabled(dir)).toBe(false);
		expect(readContextManagerMode(dir)).toBe("off");
		expect(readCompactionMaxTriggerTokens(dir)).toBeNull();
		// Writing compactionMaxTriggerTokens before evaporation.json exists must preserve legacy contextEvaporation flags
		writeCompactionMaxTriggerTokens(dir, 300_000);
		expect(readCompactionMaxTriggerTokens(dir)).toBe(300_000);
		expect(readContextManagerMode(dir)).toBe("off");
		expect(readFileSync(shared, "utf8")).toEqual(raw);
		writeChannelWatchEnabled(dir, true);
		writeContextManagerMode(dir, "evaporation");
		expect(readChannelWatchEnabled(dir)).toBe(true);
		expect(readContextManagerMode(dir)).toBe("evaporation");
		expect(readCompactionMaxTriggerTokens(dir)).toBe(300_000);
		writeCompactionMaxTriggerTokens(dir, 0);
		expect(readCompactionMaxTriggerTokens(dir)).toBeNull();
		writeCompactionMaxTriggerTokens(dir, 32_000);
		expect(readCompactionMaxTriggerTokens(dir)).toBe(32_000);
		writeCompactionMaxTriggerTokens(dir, 2_000_000);
		expect(readCompactionMaxTriggerTokens(dir)).toBe(2_000_000);
		writeCompactionMaxTriggerTokens(dir, null);
		expect(readCompactionMaxTriggerTokens(dir)).toBeNull();
		expect(() => writeCompactionMaxTriggerTokens(dir, 10_000)).toThrow(RangeError);
		expect(() => writeCompactionMaxTriggerTokens(dir, 2_500_000)).toThrow(RangeError);
		expect(readFileSync(shared, "utf8")).toEqual(raw);
		writeFileSync(evapConfigFile(dir), '{"tiers":{"snip":20},}');
		writeContextManagerMode(dir, "off");
		expect(JSON.parse(readFileSync(evapConfigFile(dir), "utf8"))).toEqual({
			enabled: false,
			tiers: { snip: 20 },
		});
		writeFileSync(evapConfigFile(dir), "{");
		expect(() => writeContextManagerMode(dir, "off")).toThrow();
		expect(readFileSync(evapConfigFile(dir), "utf8")).toBe("{");
		writeFileSync(channelConfigFile(dir), "{");
		expect(() => writeChannelWatchEnabled(dir, false)).toThrow();
		expect(readFileSync(channelConfigFile(dir), "utf8")).toEqual("{");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
