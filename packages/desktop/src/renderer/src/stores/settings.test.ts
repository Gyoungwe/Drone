import { SessionsContract } from "@drone/shared";
import { Check } from "typebox/value";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** window.pi 的 mock：settings store 经 getPi() 访问，测试环境无 preload 注入 */
const piMock = vi.hoisted(() => ({
	getPermissionConfig: vi.fn(() => Promise.resolve({ enabled: true })),
	listProviders: vi.fn(() => Promise.resolve([])),
	getModelPrefs: vi.fn(() => Promise.resolve({})),
	listSubagents: vi.fn(() => Promise.resolve([])),
	listSlashCommandsForCwd: vi.fn(() =>
		Promise.resolve([
			{ name: "skill:research-vault", description: "Vault", source: "skill", supported: true },
		]),
	),
}));
vi.mock("../api", () => ({ getPi: () => piMock }));

import { skillsFromSlashCommands, useSettingsStore } from "./settings";

beforeEach(() => {
	vi.clearAllMocks();
	useSettingsStore.setState({ error: null, loading: false, testResults: {}, testLatency: {} });
});

describe("settings store", () => {
	it("projects the draft slash-command catalog into visible skills", () => {
		expect(
			skillsFromSlashCommands([
				{ name: "skill:research-vault", description: "Vault", source: "skill", supported: true },
				{ name: "skill:research-vault", description: "duplicate", source: "skill", supported: true },
				{ name: "compact", description: "builtin", source: "builtin", supported: true },
			]),
		).toMatchObject([{ name: "research-vault", description: "Vault", scope: "user", source: "builtin" }]);
	});

	it("preserves real LoadedSkill metadata from slash commands in draft mode", () => {
		const realSkill = {
			name: "archify",
			description: "Architecture diagrams",
			scope: "user" as const,
			source: "auto",
			path: "/home/u/.agents/skills/archify/SKILL.md",
			repository: "https://github.com/tt-a1i/archify",
			repositoryPath: "archify/SKILL.md",
			disableModelInvocation: false,
		};
		expect(
			skillsFromSlashCommands([
				{
					name: "skill:archify",
					description: "Architecture diagrams",
					source: "skill",
					supported: true,
					skill: realSkill,
				},
			]),
		).toEqual([realSkill]);
	});

	it("loads skills for an empty workspace without requiring a real session", async () => {
		await useSettingsStore.getState().refresh();
		expect(piMock.listSlashCommandsForCwd).toHaveBeenCalledWith();
		expect(
			Check(
				SessionsContract.methods.listSlashCommandsForCwd.args,
				piMock.listSlashCommandsForCwd.mock.calls[0],
			),
		).toBe(true);
		expect(useSettingsStore.getState().skills).toMatchObject([{ name: "research-vault" }]);
	});
});
