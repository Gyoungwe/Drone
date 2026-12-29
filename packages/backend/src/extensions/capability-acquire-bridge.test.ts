import { createEventBus } from "@earendil-works/pi-coding-agent";
import { makeCapabilityAcquireTool } from "@gyoungwe/drone-harness";
import { expect, it, vi } from "vitest";
import { PRESET_SKILL_CATALOG_SOURCES } from "../nsh-host/handlers/skills-catalog-data";
import { makeProposalSandbox } from "../plugins/resource-proposal-test-helpers";
import { validateWhitelistedSkillSource } from "../plugins/resource-proposal-whitelist-extra";
import { attachCapabilityAcquireBridge } from "./capability-acquire-bridge";

const TRUSTED_REPOS = new Set(PRESET_SKILL_CATALOG_SOURCES.map((s) => s.repo.toLowerCase()));

it("blocks query, fragment, single/double percent-encoded, and malformed credentials skill URLs", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd } = await makeProposalSandbox(onTestFinished);
	const bus = createEventBus();
	onTestFinished(
		attachCapabilityAcquireBridge(
			bus as never,
			{ cwd, projectTrusted: true },
			{ agentDir, defaultCwd: cwd, projectTrusted: () => true },
		),
	);
	const tool = makeCapabilityAcquireTool(bus);
	const uiCtx = { cwd, isProjectTrusted: () => true, ui: { confirm: vi.fn(async () => true) } } as never;
	const base = "https://github.com/google-deepmind/science-skills/tree/main/skills/";
	for (const tail of [
		"credentials?x=1",
		"credentials#frag",
		"%63redentials",
		"%2563redentials",
		"%ZZredentials",
	]) {
		await expect(
			tool.execute(
				`cred-${tail}`,
				{ action: "install_skill", source: `${base}${tail}` },
				undefined,
				undefined,
				uiCtx,
			),
		).rejects.toThrow(/credentials|malformed/iu);
	}
});

it("allows legitimate whitelisted skill URLs and rejects encoded credentials in slug or @suffix", () => {
	expect(
		validateWhitelistedSkillSource(
			"https://github.com/google-deepmind/science-skills/tree/main/skills/citation_checker?ref=main#readme",
			TRUSTED_REPOS,
		),
	).toBeNull();
	expect(
		validateWhitelistedSkillSource("google-deepmind/science-skills@citation_checker", TRUSTED_REPOS),
	).toBeNull();
	expect(
		validateWhitelistedSkillSource("google-deepmind/science-skills@%2563redentials", TRUSTED_REPOS),
	).toMatch(/credentials/iu);
	expect(
		validateWhitelistedSkillSource(
			"https://github.com/google-deepmind/science-skills",
			TRUSTED_REPOS,
			"%63redentials",
		),
	).toMatch(/credentials/iu);
});
