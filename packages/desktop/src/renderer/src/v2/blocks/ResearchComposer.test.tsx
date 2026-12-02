// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useContextMenuStore } from "../../components/ui/ContextMenu";
import { useI18nStore } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useProjectsStore } from "../../stores/projects";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { ComposerChips } from "./ComposerChips";
import { ResearchComposer } from "./ResearchComposer";

vi.stubGlobal("React", React);

const fake = vi.hoisted(() => ({ controller: null as unknown }));
vi.mock("../../components/composer/use-composer-controller", () => ({
	useComposerController: () => fake.controller,
}));
vi.mock("../../components/composer/ComposerParts", () => ({
	ComposerNotices: () => null,
	ComposerMenus: () => null,
	ComposerQuotes: () => null,
	ComposerInputBody: () => <textarea data-testid="composer-input" />,
}));
vi.mock("../../components/composer/RunConfigPicker", () => ({ RunConfigPicker: () => null }));
vi.mock("./ComposerChips", async (importOriginal) => importOriginal());

function controller(over: Record<string, unknown> = {}) {
	return {
		cwd: "/work/alpha",
		readOnly: false,
		noModel: false,
		isStreaming: false,
		hasContent: true,
		draft: { subagent: null },
		send: {
			sending: false,
			handleSend: vi.fn(async () => undefined),
			handleStop: vi.fn(async () => undefined),
		},
		files: { handleDrop: vi.fn(), attachPath: vi.fn(async () => undefined) },
		boxRef: { current: null },
		previewImage: null,
		setPreviewImage: vi.fn(),
		...over,
	};
}

const pi = {
	pickPath: vi.fn(async () => "/data/samples.csv"),
	listProjectAllowed: vi.fn(async () => [] as string[]),
};

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	vi.stubGlobal("pi", pi);
	useBotsStore.setState({ loaded: true, rows: [] });
});
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
	useContextMenuStore.setState({ menu: null, prompt: null });
});

describe("ResearchComposer actions", () => {
	it("labels the primary button by state: start research, queue while running, dispatch with a subagent", () => {
		fake.controller = controller();
		const { rerender } = render(<ResearchComposer />);
		expect(screen.getByTestId("composer-send").textContent).toBe("开始研究");

		fake.controller = controller({ isStreaming: true });
		rerender(<ResearchComposer />);
		expect(screen.getByTestId("composer-send").textContent).toBe("排队");
		expect(screen.getByRole("button", { name: "停止" })).toBeTruthy();

		fake.controller = controller({ draft: { subagent: "reviewer" } });
		rerender(<ResearchComposer />);
		expect(screen.getByTestId("composer-send").textContent).not.toBe("开始研究");
	});

	it("sends through the shared controller, or opens model settings when no model is set", () => {
		const c = controller();
		fake.controller = c;
		const { rerender } = render(<ResearchComposer />);
		fireEvent.click(screen.getByTestId("composer-send"));
		expect(c.send.handleSend).toHaveBeenCalledOnce();

		const openWith = vi.fn();
		useSettingsStore.setState({ openWith });
		fake.controller = controller({ noModel: true });
		rerender(<ResearchComposer />);
		fireEvent.click(screen.getByTestId("composer-send"));
		expect(openWith).toHaveBeenCalledWith("models");
	});

	it("the paperclip picks a local file and attaches it as an @ reference", async () => {
		const c = controller();
		fake.controller = c;
		render(<ResearchComposer />);
		fireEvent.click(screen.getByRole("button", { name: "引用本地文件或样本表" }));
		await waitFor(() => expect(c.files.attachPath).toHaveBeenCalledWith("/data/samples.csv"));
		expect(pi.pickPath).toHaveBeenCalledWith("file", "/work/alpha");
	});
});

describe("ComposerChips", () => {
	it("project menu lists choices with the current one checked and sets the new task's folder", () => {
		const setDraftCwd = vi.fn();
		useSessionsStore.setState({ cwd: "/work/alpha", activeSessionId: null, setDraftCwd });
		useProjectsStore.setState({
			addedProjects: [],
			allSessions: [
				{
					sessionId: "a",
					sessionFile: "/s/a.jsonl",
					cwd: "/work/alpha",
					active: false,
					messageCount: 1,
					createdAt: 1,
				},
			],
		});
		render(<ComposerChips />);
		fireEvent.click(screen.getByTestId("v2-composer-project"));
		const items = useContextMenuStore.getState().menu?.groups.flat() ?? [];
		expect(items.at(-1)?.id).toBe("project:pick");
		const alpha = items.find((i) => i.id === "project:/work/alpha");
		expect(alpha?.checked).toBe(true);
		act(() => alpha?.onSelect());
		expect(setDraftCwd).toHaveBeenCalledWith("/work/alpha");
	});

	it("permission menu explains both modes and switches the current session", async () => {
		const setSessionPermissionMode = vi.fn(async () => undefined);
		useSessionsStore.setState({ activeSessionId: "s1", permissionModes: {}, setSessionPermissionMode });
		useSettingsStore.setState({ permissionGateOff: false });
		render(<ComposerChips />);
		fireEvent.click(screen.getByTestId("v2-composer-permission"));
		await waitFor(() => expect(useContextMenuStore.getState().menu).not.toBeNull());
		const items = useContextMenuStore.getState().menu?.groups.flat() ?? [];
		expect(items.map((i) => [i.id, Boolean(i.checked), Boolean(i.hint)])).toEqual([
			["permission:default", true, true],
			["permission:fullAccess", false, true],
		]);
		act(() => items[1]?.onSelect());
		expect(setSessionPermissionMode).toHaveBeenCalledWith("s1", "fullAccess");
	});

	it("shows the roster's main bot as its insect plus 主助手", () => {
		useBotsStore.setState({
			loaded: true,
			rows: [
				{
					key: "main",
					mainConflict: false,
					bot: { id: "main", name: "main", avatar: "bee", main: true } as never,
				},
			],
		});
		render(<ComposerChips />);
		expect(screen.getByTestId("v2-composer-bot").textContent).toBe("蜜蜂 · 主助手");
	});
});

describe("ComposerChips · 本项目总是允许", () => {
	it("权限菜单显示「本项目已总是允许 N 项」，展开后点一条只撤销那一条", async () => {
		pi.listProjectAllowed.mockResolvedValueOnce(["bash: git push*"]);
		const revokeProjectAllowed = vi.fn(async () => [] as string[]);
		vi.stubGlobal("pi", { ...pi, revokeProjectAllowed });
		useSessionsStore.setState({
			activeSessionId: "s1",
			permissionModes: {},
			sessions: [{ sessionId: "s1", cwd: "/work/a", active: true, createdAt: 1, messageCount: 0 }],
		} as never);
		useSettingsStore.setState({ permissionGateOff: false });
		render(<ComposerChips />);
		fireEvent.click(screen.getByTestId("v2-composer-permission"));
		await waitFor(() =>
			expect(
				useContextMenuStore
					.getState()
					.menu?.groups.flat()
					.some((i) => i.id === "permission:allowed"),
			).toBe(true),
		);
		const row = useContextMenuStore
			.getState()
			.menu?.groups.flat()
			.find((i) => i.id === "permission:allowed");
		act(() => row?.onSelect());
		const revoke = useContextMenuStore.getState().menu?.groups.flat()[0];
		expect(revoke?.id).toBe("allowed:bash: git push*");
		act(() => revoke?.onSelect());
		await waitFor(() => expect(revokeProjectAllowed).toHaveBeenCalledWith("/work/a", "bash: git push*"));
	});
});
