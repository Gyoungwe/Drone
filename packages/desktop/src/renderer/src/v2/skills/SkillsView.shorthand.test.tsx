// @vitest-environment jsdom
import type { McpConfigSnapshot, McpStatus } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bot, botsBridge } from "../../components/bots/fixtures/bot-fixtures";
import { useI18nStore } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useCatalogStore } from "../../stores/catalog";
import { COMPOSER_FOCUS_EVENT, NEW_SESSION_DRAFT_KEY, useDraftStore } from "../../stores/drafts";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { useUiStore } from "../../stores/ui";
import { useBriefStore } from "./brief-store";
import { SkillsView } from "./SkillsView";

vi.stubGlobal("React", React);
vi.mock("../../lib/restart-research-skills", () => ({
	restartForResearchSkillsWithGuard: vi.fn(async () => true),
}));

const SHA = "b".repeat(64);
const mcpConfig: McpConfigSnapshot = { path: "/m", cwd: null, servers: [] };
const mcpStatus: McpStatus = {
	version: 1,
	servers: [],
	totalTools: 0,
	totalResources: 0,
	connectedCount: 0,
	disabledCount: 0,
};

function setup() {
	const bridge = botsBridge([bot("main", { name: "蜜蜂", main: true, avatar: "bee" })]);
	const pi = {
		...bridge,
		listSkillRepositories: vi.fn(async () => []),
		getMcpConfig: vi.fn(async () => mcpConfig),
		getMcpStatus: vi.fn(async () => mcpStatus),
		getZoteroStatus: vi.fn(async () => ({ command: null, localApiReachable: true })),
		getInstitutionalStatus: vi.fn(async () => {
			throw new Error("offline");
		}),
		onMcpEvent: vi.fn(() => () => undefined),
		getResourceBriefs: vi.fn(async () => ({})),
		generateResourceBriefs: vi.fn(async () => ({ status: "unavailable" as const })),
		previewSkillUrl: vi.fn(async (url: string) => ({
			url,
			finalUrl: url,
			sha256: SHA,
			bytes: 128,
			name: "find-skills",
			description: "Discover skills",
		})),
		addSkillRepository: vi.fn(async () => ({ id: "r1", name: "find-skills" })),
		latestPackageVersions: vi.fn(async () => ({})),
		listPluginSources: vi.fn(async () => []),
	};
	vi.stubGlobal("pi", pi);
	return pi;
}

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ cwd: null, activeSessionId: null });
	useSettingsStore.setState({ skills: [], refresh: async () => undefined });
	useCatalogStore.setState({ configuredPackages: [], refreshConfiguredPackages: async () => undefined });
	useBotsStore.setState(useBotsStore.getInitialState());
	useBriefStore.setState({ briefs: {}, progress: null });
	useDraftStore.setState({ bySession: {} });
	useUiStore.setState({ view: "skills" });
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

describe("SkillsView shorthand import & AI create entry", () => {
	it("resolves owner/repo@skill shorthand with fallback candidate and installs using finalUrl + sha256", async () => {
		const pi = setup();
		pi.previewSkillUrl.mockRejectedValueOnce(new Error("404 Not Found")).mockResolvedValueOnce({
			url: "https://raw.githubusercontent.com/vercel-labs/skills/HEAD/find-skills/SKILL.md",
			finalUrl: "https://raw.githubusercontent.com/vercel-labs/skills/main/find-skills/SKILL.md",
			sha256: SHA,
			bytes: 128,
			name: "find-skills",
			description: "Discover skills",
		});

		render(<SkillsView />);
		fireEvent.click(screen.getByRole("button", { name: "从 URL 添加" }));
		const modal = within(await screen.findByTestId("v2-url-modal"));
		fireEvent.change(modal.getByLabelText("链接"), { target: { value: "vercel-labs/skills@find-skills" } });
		fireEvent.change(modal.getByLabelText("许可协议"), { target: { value: "MIT" } });
		fireEvent.click(modal.getByRole("button", { name: "读取并核对" }));

		expect(await modal.findByText(SHA)).toBeTruthy();
		expect(pi.previewSkillUrl).toHaveBeenNthCalledWith(
			1,
			"https://raw.githubusercontent.com/vercel-labs/skills/HEAD/skills/find-skills/SKILL.md",
		);
		expect(pi.previewSkillUrl).toHaveBeenNthCalledWith(
			2,
			"https://raw.githubusercontent.com/vercel-labs/skills/HEAD/find-skills/SKILL.md",
		);

		fireEvent.click(modal.getByRole("button", { name: "添加至宿主库" }));
		await waitFor(() =>
			expect(pi.addSkillRepository).toHaveBeenCalledWith({
				kind: "url",
				source: "https://raw.githubusercontent.com/vercel-labs/skills/main/find-skills/SKILL.md",
				license: "MIT",
				sha256: SHA,
			}),
		);
	});
});

describe("SkillsView — git tree shorthand and AI create entry", () => {
	it("splits GitHub tree URL into git source, ref and subpath for skillRepo", async () => {
		const pi = setup();
		render(<SkillsView />);
		fireEvent.click(screen.getByRole("button", { name: "从 URL 添加" }));
		const modal = within(await screen.findByTestId("v2-url-modal"));
		fireEvent.change(modal.getByLabelText("归属分类"), { target: { value: "skillRepo" } });
		fireEvent.change(modal.getByLabelText("链接"), {
			target: { value: "https://github.com/anthropics/skills/tree/main/skills/bio" },
		});
		fireEvent.change(modal.getByLabelText("许可协议"), { target: { value: "Apache-2.0" } });
		fireEvent.click(modal.getByRole("button", { name: "添加至宿主库" }));

		await waitFor(() =>
			expect(pi.addSkillRepository).toHaveBeenCalledWith({
				kind: "git",
				source: "https://github.com/anthropics/skills.git",
				ref: "main",
				subpath: "skills/bio",
				license: "Apache-2.0",
			}),
		);
	});

	it("switches to chat view and pre-fills composer draft when clicking AI Create", async () => {
		setup();
		const onFocus = vi.fn();
		window.addEventListener(COMPOSER_FOCUS_EVENT, onFocus);
		try {
			render(<SkillsView />);
			fireEvent.click(screen.getByRole("button", { name: "AI 生成 / 编排" }));
			expect(useUiStore.getState().view).toBe("chat");
			const draft = useDraftStore.getState().bySession[NEW_SESSION_DRAFT_KEY];
			expect(draft?.text).toContain("studio_check");
			expect(draft?.text).toContain("studio_verify");
			expect(draft?.text).not.toMatch(/HTML/i);
			expect(onFocus).toHaveBeenCalledTimes(1);
		} finally {
			window.removeEventListener(COMPOSER_FOCUS_EVENT, onFocus);
		}
	});
});
