// @vitest-environment jsdom
import type { DecisionModelSettings } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { VaultDeepContentTidyModal } from "./VaultDeepContentTidyModal";

const DOCS = [
	{
		id: "rnaseq/tximport.md",
		ext: "MD" as const,
		title: "tximport 定量笔记",
		meta: "MD",
		wikiIds: [],
		memoryIds: [],
		excerpt: "tximport summary",
	},
];

function stubHost(settings: DecisionModelSettings) {
	const host = {
		getDecisionModelSettings: vi.fn(async () => settings),
		createSession: vi.fn(async () => ({
			sessionId: "sess-tidy-engine",
			cwd: "/lab/project",
			title: "Deep Tidy",
			updatedAt: Date.now(),
		})),
		prompt: vi.fn(async () => undefined),
		listSessions: vi.fn(async () => []),
	};
	vi.stubGlobal("pi", host);
	return host;
}

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("VaultDeepContentTidyModal decision engine display (Laya / Jev / disabled)", () => {
	it("displays Local Decision Model (Laya) without hardcoded Jev when laya-local is enabled and ready", async () => {
		const host = stubHost({
			enabled: true,
			engine: "laya-local",
			apiKeySet: false,
			corpusCaptureEnabled: false,
			points: {
				catalogClassify: true,
				turnRouting: true,
				routineScreening: true,
				recallGate: true,
				recallRerank: true,
				memoryWriteGate: true,
			},
			localLaya: {
				installed: true,
				runtimeReady: true,
				platformSupported: true,
				modelId: "drone-laya-1.0",
				modelSource: "builtin-hf",
				modelDir: "/tmp/laya",
				diskBytes: 1024,
				state: "ready-idle",
			},
		});

		render(<VaultDeepContentTidyModal docs={DOCS} cwd="/lab/project" onClose={vi.fn()} />);
		const modal = screen.getByTestId("v2-kn-deep-tidy-modal");

		await waitFor(() => expect(within(modal).getByText("本地决策模型（Laya）")).toBeTruthy());
		expect(modal.textContent).toContain("本地决策模型（Laya） 先行聚类 + 精读重组（推荐）");
		expect(modal.textContent).not.toContain("Jev");

		fireEvent.click(screen.getByTestId("v2-kn-deep-tidy-submit"));
		await waitFor(() => expect(host.prompt).toHaveBeenCalled());
		const promptText = (host.prompt.mock.calls[0] as unknown[])[1] as string;
		expect(promptText).toContain("本地决策模型（Laya）");
		expect(promptText).toContain("drone-laya-1.0");
		expect(promptText).not.toContain("Jev");
	});

	it("displays remote Jev model when typesafe-cloud is enabled with apiKeySet", async () => {
		stubHost({
			enabled: true,
			engine: "typesafe-cloud",
			apiKeySet: true,
			corpusCaptureEnabled: false,
			resolvedModel: "jev-1.14.0",
			points: {
				catalogClassify: true,
				turnRouting: true,
				routineScreening: true,
				recallGate: true,
				recallRerank: true,
				memoryWriteGate: true,
			},
		});

		render(<VaultDeepContentTidyModal docs={DOCS} cwd="/lab/project" onClose={vi.fn()} />);
		const modal = screen.getByTestId("v2-kn-deep-tidy-modal");

		await waitFor(() => expect(within(modal).getByText("Jev jev-1.14.0")).toBeTruthy());
		expect(modal.textContent).toContain("Jev 先行聚类 + 精读重组（推荐）");
	});
});

describe("VaultDeepContentTidyModal disabled fallback", () => {
	it("displays Current Session Model fallback without Jev when decision model is disabled", async () => {
		const host = stubHost({
			enabled: false,
			engine: "laya-local",
			apiKeySet: false,
			corpusCaptureEnabled: false,
			points: {
				catalogClassify: true,
				turnRouting: true,
				routineScreening: true,
				recallGate: true,
				recallRerank: true,
				memoryWriteGate: true,
			},
		});

		render(<VaultDeepContentTidyModal docs={DOCS} cwd="/lab/project" onClose={vi.fn()} />);
		const modal = screen.getByTestId("v2-kn-deep-tidy-modal");

		await waitFor(() => expect(within(modal).getByText("当前会话主模型")).toBeTruthy());
		expect(modal.textContent).toContain("当前会话主模型 先行聚类 + 精读重组（推荐）");
		expect(modal.textContent).not.toContain("Jev");

		fireEvent.click(screen.getByTestId("v2-kn-deep-tidy-submit"));
		await waitFor(() => expect(host.prompt).toHaveBeenCalled());
		const promptText = (host.prompt.mock.calls[0] as unknown[])[1] as string;
		expect(promptText).toContain("当前会话主模型");
		expect(promptText).not.toContain("Jev");
	});
});
