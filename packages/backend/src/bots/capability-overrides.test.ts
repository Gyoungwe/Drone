import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	applyBotCapabilityPatch,
	botCapabilityOverridesPath,
	readBotCapabilityOverridesSync,
	resetBotCapabilityOverride,
	resolveEffectiveBotCapabilities,
} from "./capability-overrides";

const temps: string[] = [];

async function makeTempAgentDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "drone-t913-overrides-"));
	temps.push(dir);
	return dir;
}

afterEach(async () => {
	while (temps.length) {
		const dir = temps.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("bot capability overrides persistence", () => {
	it("writes atomically into agentDir/drone/bot-capability-overrides.json with readback", async () => {
		const agentDir = await makeTempAgentDir();
		const saved = await applyBotCapabilityPatch(
			agentDir,
			{
				botId: "analysis",
				addSkills: ["custom-bio-pipeline"],
				removeSkills: ["scanpy-qc"],
				addExtensions: ["pi-plot"],
			},
			{ isMain: false, defaultSkills: ["differential-expression", "scanpy-qc"], defaultExtensions: [] },
		);

		expect(saved?.addedSkills).toEqual(["custom-bio-pipeline"]);
		expect(saved?.removedSkills).toEqual(["scanpy-qc"]);
		expect(saved?.addedExtensions).toEqual(["pi-plot"]);
		const filePath = botCapabilityOverridesPath(agentDir);
		expect(existsSync(filePath)).toBe(true);
		expect(existsSync(join(agentDir, "settings.json"))).toBe(false);

		const onDisk = JSON.parse(await readFile(filePath, "utf8")) as {
			v: number;
			overrides: Record<string, unknown>;
		};
		expect(onDisk.v).toBe(1);
		expect(readBotCapabilityOverridesSync(agentDir).analysis).toMatchObject({
			addedSkills: ["custom-bio-pipeline"],
			removedSkills: ["scanpy-qc"],
			addedExtensions: ["pi-plot"],
		});
	});

	it("falls back safely when overrides file is corrupt JSON", async () => {
		const agentDir = await makeTempAgentDir();
		const filePath = botCapabilityOverridesPath(agentDir);
		await applyBotCapabilityPatch(
			agentDir,
			{ botId: "literature", addSkills: ["zotero-pro"] },
			{ isMain: false, defaultSkills: [], defaultExtensions: [] },
		);
		await writeFile(filePath, "{not valid json", "utf8");
		expect(readBotCapabilityOverridesSync(agentDir)).toEqual({});
	});
});

describe("bot capability overrides merge & reset", () => {
	it("merges base ∪ auto ∪ added \\ removed and clears empty overrides on revert", async () => {
		const agentDir = await makeTempAgentDir();
		const defaults = {
			isMain: false,
			defaultSkills: ["differential-expression", "scanpy-qc"],
			defaultExtensions: [],
		};

		const override = await applyBotCapabilityPatch(
			agentDir,
			{ botId: "analysis", addSkills: ["extra-skill"], removeSkills: ["scanpy-qc"] },
			defaults,
		);
		const effective = resolveEffectiveBotCapabilities({
			isMain: false,
			baseSkills: ["differential-expression"],
			autoSkills: ["scanpy-qc"],
			baseExtensions: [],
			override,
		});
		expect(effective.skills).toEqual(["differential-expression", "extra-skill"]);
		expect(effective.autoSkills).toEqual(["scanpy-qc"]);
		expect(effective.hasCapabilityOverrides).toBe(true);
		expect(effective.removedSkills).toEqual(["scanpy-qc"]);

		const reverted = await applyBotCapabilityPatch(
			agentDir,
			{ botId: "analysis", addSkills: ["scanpy-qc"], removeSkills: ["extra-skill"] },
			defaults,
		);
		expect(reverted).toBeUndefined();
		expect(readBotCapabilityOverridesSync(agentDir).analysis).toBeUndefined();
	});

	it("tracks main bot removals cleanly and supports resetBotCapabilityOverride", async () => {
		const agentDir = await makeTempAgentDir();
		const override = await applyBotCapabilityPatch(
			agentDir,
			{ botId: "main", removeSkills: ["noisy-skill"], removeExtensions: ["pi-noise"] },
			{ isMain: true, defaultSkills: [], defaultExtensions: [] },
		);
		expect(override?.removedSkills).toEqual(["noisy-skill"]);
		expect(override?.removedExtensions).toEqual(["pi-noise"]);

		const effective = resolveEffectiveBotCapabilities({
			isMain: true,
			baseSkills: ["main-delegate"],
			autoSkills: [],
			baseExtensions: [],
			override,
		});
		expect(effective.hasCapabilityOverrides).toBe(true);
		expect(effective.removedSkills).toEqual(["noisy-skill"]);

		await resetBotCapabilityOverride(agentDir, "main");
		expect(readBotCapabilityOverridesSync(agentDir).main).toBeUndefined();
	});
});

describe("bot capability overrides hardening: prototype pollution, concurrency & open MCP", () => {
	it("ignores prototype-pollution keys and rejects invalid botIds", async () => {
		const agentDir = await makeTempAgentDir();
		const filePath = botCapabilityOverridesPath(agentDir);
		await applyBotCapabilityPatch(
			agentDir,
			{ botId: "analysis", addSkills: ["safe-skill"] },
			{ isMain: false, defaultSkills: [], defaultExtensions: [] },
		);
		const crafted = JSON.stringify({
			v: 1,
			overrides: {
				__proto__: { addedSkills: ["evil-proto"], updatedAt: "2026-01-01T00:00:00.000Z" },
				constructor: { addedSkills: ["evil-ctor"], updatedAt: "2026-01-01T00:00:00.000Z" },
				prototype: { addedSkills: ["evil-prototype"], updatedAt: "2026-01-01T00:00:00.000Z" },
				"bad/id": { addedSkills: ["evil-path"], updatedAt: "2026-01-01T00:00:00.000Z" },
				analysis: { addedSkills: ["safe-skill"], updatedAt: "2026-01-01T00:00:00.000Z" },
			},
		});
		await writeFile(filePath, crafted, "utf8");
		const parsed = readBotCapabilityOverridesSync(agentDir);
		expect(Object.getPrototypeOf(parsed)).toBeNull();
		expect(Object.keys(parsed)).toEqual(["analysis"]);
		expect(parsed.analysis?.addedSkills).toEqual(["safe-skill"]);

		await expect(
			applyBotCapabilityPatch(
				agentDir,
				{ botId: "__proto__", addSkills: ["x"] },
				{ isMain: false, defaultSkills: [], defaultExtensions: [] },
			),
		).rejects.toThrow(/bot-id-invalid/i);
		await expect(resetBotCapabilityOverride(agentDir, "constructor")).rejects.toThrow(/bot-id-invalid/i);
	});

	it("serializes concurrent writes across bots without lost updates or readback mismatch", async () => {
		const agentDir = await makeTempAgentDir();
		await Promise.all([
			applyBotCapabilityPatch(
				agentDir,
				{ botId: "analysis", addSkills: ["s-analysis"] },
				{ isMain: false, defaultSkills: [], defaultExtensions: [] },
			),
			applyBotCapabilityPatch(
				agentDir,
				{ botId: "literature", addSkills: ["s-lit"] },
				{ isMain: false, defaultSkills: [], defaultExtensions: [] },
			),
			applyBotCapabilityPatch(
				agentDir,
				{ botId: "knowledge", addSkills: ["s-know"] },
				{ isMain: false, defaultSkills: [], defaultExtensions: [] },
			),
			applyBotCapabilityPatch(
				agentDir,
				{ botId: "main", removeSkills: ["noisy-skill"] },
				{ isMain: true, defaultSkills: [], defaultExtensions: [] },
			),
		]);

		const persisted = readBotCapabilityOverridesSync(agentDir);
		expect(persisted.analysis?.addedSkills).toEqual(["s-analysis"]);
		expect(persisted.literature?.addedSkills).toEqual(["s-lit"]);
		expect(persisted.knowledge?.addedSkills).toEqual(["s-know"]);
		expect(persisted.main?.removedSkills).toEqual(["noisy-skill"]);
	});

	it("preserves open mcpServers (undefined) when only removedMcpServers is set", () => {
		const effective = resolveEffectiveBotCapabilities({
			isMain: false,
			baseSkills: [],
			autoSkills: [],
			baseExtensions: [],
			override: { removedMcpServers: ["pubmed"], updatedAt: "2026-01-01T00:00:00.000Z" },
		});
		expect(effective.mcpServers).toBeUndefined();
		expect(effective.removedMcpServers).toEqual(["pubmed"]);
		expect(effective.hasCapabilityOverrides).toBe(true);
	});
});
