import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { channelConfigFile, evapConfigFile } from "@gyoungwe/drone-contracts";
import { expect, it } from "vitest";
import {
	readChannelWatchEnabled,
	readContextManagerMode,
	writeChannelWatchEnabled,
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
		writeChannelWatchEnabled(dir, true);
		writeContextManagerMode(dir, "evaporation");
		expect(readChannelWatchEnabled(dir)).toBe(true);
		expect(readContextManagerMode(dir)).toBe("evaporation");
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
