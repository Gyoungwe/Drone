import type { ContextManagerMode } from "@drone/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** window.pi 的 mock：settings store 经 getPi() 访问，测试环境无 preload 注入 */
const piMock = vi.hoisted(() => ({
	// refresh() 会并行拉多个本地配置，无关成员给最小 stub
	getPermissionConfig: vi.fn(() => Promise.resolve({ enabled: true })),
	getChannelWatchConfig: vi.fn(() => Promise.resolve({ enabled: true })),
	listProviders: vi.fn(() => Promise.resolve({ providers: [] })),
	getModelPrefs: vi.fn(() => Promise.resolve({})),
	listSubagents: vi.fn(() => Promise.resolve([])),
	listSlashCommandsForCwd: vi.fn(() =>
		Promise.resolve([
			{ name: "skill:research-vault", description: "Vault", source: "skill", supported: true },
		]),
	),
	getContextManagerConfig: vi.fn(() => Promise.resolve({ mode: "evaporation" })),
	setContextManagerMode: vi.fn(() => Promise.resolve()),
}));
vi.mock("../api", () => ({ getPi: () => piMock }));

import { skillsFromSlashCommands, useSettingsStore } from "./settings";

function resetStore() {
	useSettingsStore.setState({
		contextManagerMode: null,
		error: null,
		loading: false,
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	resetStore();
});

describe("settings store：contextManagerMode（乐观更新 + 失败回滚）", () => {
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
		expect(piMock.listSlashCommandsForCwd).toHaveBeenCalledWith(undefined);
		expect(useSettingsStore.getState().skills).toMatchObject([{ name: "research-vault" }]);
	});

	it("独立加载：getContextManagerConfig 结果进 store", async () => {
		piMock.getContextManagerConfig.mockResolvedValue({ mode: "evaporation" as ContextManagerMode });
		await useSettingsStore.getState().refresh();
		expect(useSettingsStore.getState().contextManagerMode).toBe("evaporation");
	});

	it("加载失败不置值（保持 null，静默）", async () => {
		piMock.getContextManagerConfig.mockRejectedValue(new Error("boom"));
		await useSettingsStore.getState().refresh();
		expect(useSettingsStore.getState().contextManagerMode).toBeNull();
	});

	it("切换成功：乐观更新生效", async () => {
		useSettingsStore.setState({ contextManagerMode: "off" });
		await useSettingsStore.getState().setContextManagerMode("evaporation");
		expect(piMock.setContextManagerMode).toHaveBeenCalledWith("evaporation");
		expect(useSettingsStore.getState().contextManagerMode).toBe("evaporation");
		expect(useSettingsStore.getState().error).toBeNull();
	});

	it("切换失败：回滚上一模式并记录错误", async () => {
		useSettingsStore.setState({ contextManagerMode: "evaporation" });
		piMock.setContextManagerMode.mockRejectedValue(new Error("disk full"));
		await useSettingsStore.getState().setContextManagerMode("off");
		expect(useSettingsStore.getState().contextManagerMode).toBe("evaporation");
		expect(useSettingsStore.getState().error).toBe("disk full");
	});
});
