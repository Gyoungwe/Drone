// @vitest-environment jsdom
import type { LoadedSkill } from "@drone/shared";
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useResearchSkillUpdateStore } from "../../stores/research-skill-update";
import { useBuiltinSkillRepoItems } from "./builtin-skill-repos";
import type { CapItem } from "./capability-items";
import { resolveSkillRepoUrl } from "./capability-urls";
import { buildSkillRepoGroups } from "./skill-repo-groups";

describe("skill-repo-groups & research-pack hot reload", () => {
	beforeEach(() => {
		useResearchSkillUpdateStore.setState({ state: null });
	});

	it("maps /skills/research-packs/bioskills/ skills to GPTomics/bioSkills instead of Local Skills", () => {
		const skill: LoadedSkill = {
			name: "bioskills-rnaseq-qc",
			description: "RNA-seq QC workflow",
			scope: "user",
			source: "user",
			path: "/Users/test/.pi/agent/skills/research-packs/bioskills/rnaseq-qc/SKILL.md",
			disableModelInvocation: false,
		};

		const repoUrl = resolveSkillRepoUrl(skill);
		expect(repoUrl).toBe("https://github.com/GPTomics/bioSkills");

		const items: CapItem[] = [
			{
				id: "builtin-repo:bioskills",
				category: "skill",
				name: "GPTomics/bioSkills",
				type: "内置源",
				description: "已安装 77 个技能",
				assign: null,
				repoUrl: "https://github.com/GPTomics/bioSkills",
				builtinPack: {
					id: "bioskills",
					installed: true,
					updateAvailable: false,
					busy: false,
				},
			},
			{
				id: `skill:${skill.name}`,
				category: "skill",
				name: skill.name,
				type: "Skill",
				description: skill.description,
				assign: { kind: "skill", name: skill.name },
				address: skill.path,
				repoUrl,
			},
		];

		const groups = buildSkillRepoGroups(items, "zh");
		const bioGroup = groups.find((g) => g.title === "GPTomics/bioSkills");
		const localGroup = groups.find((g) => g.kind === "local");
		expect(bioGroup?.skills).toHaveLength(1);
		expect(bioGroup?.skills[0]?.name).toBe("bioskills-rnaseq-qc");
		expect(localGroup).toBeUndefined();
	});
});

describe("useBuiltinSkillRepoItems multi-pack refresh", () => {
	beforeEach(() => {
		useResearchSkillUpdateStore.setState({ state: null });
	});

	it("triggers onInstalled immediately when any pack's installedCommit or skillCount changes during multi-pack updates", () => {
		const onInstalled = vi.fn();
		vi.spyOn(useResearchSkillUpdateStore.getState(), "loadStatus").mockResolvedValue(undefined);

		useResearchSkillUpdateStore.setState({
			state: {
				phase: "downloading",
				percent: 30,
				activePackId: "bioskills",
				packs: [
					{ id: "bioskills", repository: "GPTomics/bioSkills", installedCommit: null, skillCount: 0 },
					{
						id: "scientific",
						repository: "K-Dense-AI/scientific-agent-skills",
						installedCommit: null,
						skillCount: 0,
					},
				],
			},
		});

		renderHook(() => useBuiltinSkillRepoItems("zh", onInstalled));
		expect(onInstalled).not.toHaveBeenCalled();

		// First pack finishes while second pack is still downloading (phase remains "downloading")
		act(() => {
			useResearchSkillUpdateStore.setState({
				state: {
					phase: "downloading",
					percent: 50,
					activePackId: "scientific",
					packs: [
						{ id: "bioskills", repository: "GPTomics/bioSkills", installedCommit: "abc1234", skillCount: 77 },
						{
							id: "scientific",
							repository: "K-Dense-AI/scientific-agent-skills",
							installedCommit: null,
							skillCount: 0,
						},
					],
				},
			});
		});

		expect(onInstalled).toHaveBeenCalledTimes(1);
	});
});
