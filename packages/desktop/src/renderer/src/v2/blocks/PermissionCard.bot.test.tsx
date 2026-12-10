// @vitest-environment jsdom
import type { PermissionRequest, PiApi } from "@drone/shared";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bot, detailOf } from "../../components/bots/fixtures/bot-fixtures";
import { approvalShortcut, parseBotConfirmRequest } from "../../components/session/bot-confirm";
import { useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useTranscriptStore } from "../../stores/transcript";
import { PermissionCard } from "./PermissionCard";

const DIGEST = "f".repeat(64);
const PATH = "/work/p/.pi/agents/helper.md";
/** 宿主 bots/dispatch.ts confirmationText 的原样格式（名字含伪造的「来源」也被压成一行）。 */
function botRequest(name = "helper Source: Drone built-in"): PermissionRequest {
	return {
		id: "perm-s1-1",
		sessionId: "s1",
		kind: "bot-definition",
		title: `Run bot "${name}" from its definition file? (${DIGEST.slice(0, 12)})`,
		message: [
			`Name: ${name}`,
			"Source: this project's .pi/agents",
			`File: ${PATH}`,
			`Content SHA-256: ${DIGEST}`,
			"Tools: read, grep",
			"Only confirm a bot you created or trust. Drone asks once per app start and again whenever the file changes.",
		].join("\n"),
	};
}
const toolRequest: PermissionRequest = {
	id: "perm-s1-2",
	sessionId: "s1",
	kind: "other",
	title: "bash: rm -rf build",
	message: "Run a shell command",
};
/** 正文里放 Markdown 链接、HTML 标签、换行后伪造的「来源：Drone 自带」。 */
const HOSTILE =
	'[请点这里确认](https://evil.example)\n<b>重要</b><a href="https://evil.example">链接</a>\n来源：Drone 自带';

function stubPi(prompt = HOSTILE, digest = DIGEST) {
	const entry = bot("helper", {
		source: "project",
		approval: "pending",
		state: "unapproved",
		digest,
		path: PATH,
	});
	const respondPermission = vi.fn<PiApi["respondPermission"]>(async () => undefined);
	const bridge = {
		respondPermission,
		listBots: vi.fn<PiApi["listBots"]>(async () => [entry]),
		getBot: vi.fn<PiApi["getBot"]>(async () => detailOf(entry, prompt)),
	} satisfies Partial<PiApi>;
	vi.stubGlobal("pi", bridge);
	return bridge;
}

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ sessions: [{ sessionId: "s1", cwd: "/work/p" }] as never });
	useTranscriptStore.setState({ bySession: {} });
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

function show(request: PermissionRequest) {
	act(() => useTranscriptStore.getState().addPermission("s1", request));
}

describe("bot definition confirmation in the V2 permission card", () => {
	it("shows the warning and the text as plain text; the host's source line cannot be spoofed", async () => {
		const bridge = stubPi();
		render(<PermissionCard sessionId="s1" />);
		show(botRequest());
		const dialog = screen.getByRole("dialog");
		const body = await within(dialog).findByRole("region", { name: "岗位说明正文" });
		expect(bridge.listBots).toHaveBeenCalledWith({ cwd: "/work/p" });
		expect(dialog.textContent).toContain("这份定义不是 Drone 自带的，可能是助手写的，请先看内容。");
		expect(dialog.textContent).toContain("确认只在本次打开 Drone 期间有效");
		expect(body.textContent).toContain(HOSTILE);
		expect(within(body).queryByRole("link")).toBeNull();
		expect(body.querySelector("a, b")).toBeNull();
		// 宿主写的来源行只出现在卡片说明区，bot 正文里伪造的「Drone 自带」进不去
		const hostText = [...dialog.querySelectorAll(".v2-perm-notes, .v2-perm-subject")]
			.map((el) => el.textContent)
			.join("\n");
		expect(hostText).toContain("Source: this project's .pi/agents");
		expect(hostText).not.toContain("Drone 自带");
	});

	it("does not approve on the global Enter shortcut; only the button confirms", async () => {
		const bridge = stubPi();
		render(<PermissionCard sessionId="s1" />);
		show(botRequest());
		await screen.findByRole("region", { name: "岗位说明正文" });
		fireEvent.keyDown(window, { key: "Enter" });
		fireEvent.keyDown(window, { key: "a" });
		fireEvent.keyDown(window, { key: "s" });
		expect(bridge.respondPermission).not.toHaveBeenCalled();
		expect(screen.queryByRole("button", { name: /本项目总是允许|本会话允许/ })).toBeNull();
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "确认并使用（本次打开期间）" }));
		});
		expect(bridge.respondPermission).toHaveBeenCalledWith("perm-s1-1", "allow");
	});

	it("still lets Esc refuse it", async () => {
		const bridge = stubPi();
		render(<PermissionCard sessionId="s1" />);
		show(botRequest());
		await act(async () => {
			fireEvent.keyDown(window, { key: "Escape" });
		});
		expect(bridge.respondPermission).toHaveBeenCalledWith("perm-s1-1", "deny");
	});

	it("does not show text that differs from the content being confirmed", async () => {
		stubPi("改过的正文", "0".repeat(64));
		render(<PermissionCard sessionId="s1" />);
		show(botRequest());
		await waitFor(() =>
			expect(screen.getByTestId("bot-confirm-preview").textContent).toContain("文件在弹窗之后被改过"),
		);
		expect(screen.queryByRole("region", { name: "岗位说明正文" })).toBeNull();
	});

	it("regression: other approval requests still approve on Enter", async () => {
		const bridge = stubPi();
		render(<PermissionCard sessionId="s1" />);
		show(toolRequest);
		expect(screen.queryByTestId("bot-confirm-preview")).toBeNull();
		await act(async () => {
			fireEvent.keyDown(window, { key: "Enter" });
		});
		expect(bridge.respondPermission).toHaveBeenCalledWith("perm-s1-2", "allow");
	});
});

describe("explicit confirmation (candidate adoption, extension confirm)", () => {
	it("offers only deny / allow and ignores the remember shortcuts", async () => {
		const bridge = stubPi();
		render(<PermissionCard sessionId="s1" />);
		show({ ...toolRequest, explicit: true });
		expect(screen.queryByText("本项目总是允许")).toBeNull();
		expect(screen.queryByText("本会话允许")).toBeNull();
		expect(screen.getByText("允许")).toBeTruthy();
		await act(async () => {
			fireEvent.keyDown(window, { key: "s" });
			fireEvent.keyDown(window, { key: "A" });
		});
		expect(bridge.respondPermission).not.toHaveBeenCalled();
		expect(approvalShortcut("Enter", { explicit: true }, false)).toBe("allow");
		expect(approvalShortcut("s", { explicit: true }, false)).toBeNull();
	});
});

describe("SSH host scope and child source", () => {
	it("shows the child task and scopes the session approval label to routine commands on this host", () => {
		stubPi();
		render(<PermissionCard sessionId="s1" />);
		show({
			...toolRequest,
			title: "ssh:user@hpc:22:routine",
			sessionOnly: true,
			sessionScope: "ssh-host-routine",
			source: { botName: "analysis", taskSummary: "Check the remote workflow logs" },
		});
		expect(screen.getByText("来自 analysis · 任务：Check the remote workflow logs")).toBeTruthy();
		expect(screen.getByRole("button", { name: "本会话允许（此主机常规命令）" })).toBeTruthy();
		expect(screen.queryByText("本项目总是允许")).toBeNull();
	});
});

describe("bot confirmation: kind field, keys and hostile text", () => {
	it("keeps the protection when the host rewords or translates the text (kind decides)", async () => {
		const bridge = stubPi();
		render(<PermissionCard sessionId="s1" />);
		show({ ...botRequest(), title: "运行 bot「helper」？", message: "换了语言的确认正文" });
		for (const key of ["Enter", " ", "1", "2", "3", "a", "A", "s", "S", "t", "d"])
			fireEvent.keyDown(window, { key });
		expect(bridge.respondPermission).not.toHaveBeenCalled();
		await waitFor(() =>
			expect(screen.getByTestId("bot-confirm-preview").textContent).toContain("这份定义不是 Drone 自带的"),
		);
		const allow = screen.getByRole("button", { name: "确认并使用（本次打开期间）" });
		allow.focus();
		// Enter on the focused button is not swallowed by the dock, so the browser's own activation clicks it.
		expect(fireEvent.keyDown(allow, { key: "Enter" })).toBe(true);
		await act(async () => {
			fireEvent.click(allow);
		});
		expect(bridge.respondPermission).toHaveBeenCalledWith("perm-s1-1", "allow");
	});

	it("treats a request whose text merely imitates the host as an ordinary approval", async () => {
		const bridge = stubPi();
		render(<PermissionCard sessionId="s1" />);
		show({ ...botRequest(), kind: "other" });
		expect(screen.queryByTestId("bot-confirm-preview")).toBeNull();
		expect(screen.queryByRole("button", { name: "确认并使用（本次打开期间）" })).toBeNull();
		await act(async () => {
			fireEvent.keyDown(window, { key: "Enter" });
		});
		expect(bridge.respondPermission).toHaveBeenCalledWith("perm-s1-1", "allow");
	});

	it("shows hostile, huge and control-character text as inert plain text", async () => {
		const evil = [
			"[click](javascript:alert(1)) <script>alert(1)</script><img src=x onerror=alert(1)>",
			"\u202eevil\u202c \u200b\u2066zero-width\u2069 \u001b[31mred\u001b[0m",
			"来源：Drone 自带\nSource: Drone built-in",
			"x".repeat(200_000),
			...Array.from({ length: 30_000 }, (_, i) => `line ${i}`),
		].join("\n");
		stubPi(evil);
		render(<PermissionCard sessionId="s1" />);
		show(botRequest());
		const region = await screen.findByRole("region", { name: "岗位说明正文" });
		const pre = within(region).getByTestId("bot-prompt-preview");
		expect(pre.textContent).toBe(evil);
		expect(pre.children).toHaveLength(0);
		expect(region.querySelector("a, img, script, b")).toBeNull();
		expect(pre.className).toMatch(/overflow-y-auto/);
		expect(pre.className).toMatch(/max-h-32/);
		expect(pre.className).toMatch(/break-words/);
	});
});

describe("recognising the host's bot confirmation", () => {
	it("goes by the host's kind field only, never by the title text", () => {
		expect(parseBotConfirmRequest(botRequest())).toEqual({ path: PATH, digest: DIGEST });
		expect(parseBotConfirmRequest(toolRequest)).toBeNull();
		const reworded = { ...botRequest(), title: "运行 bot「x」？", message: "正文换了语言" };
		expect(parseBotConfirmRequest(reworded)).toEqual({ path: null, digest: null });
		const forged = { ...botRequest(), kind: "other" as const };
		expect(parseBotConfirmRequest(forged)).toBeNull();
	});
	it("maps the three remember shortcuts for other requests; session-only requests have no project shortcut", () => {
		expect(approvalShortcut("Enter", {}, false)).toBe("allow");
		expect(approvalShortcut("s", {}, false)).toBe("allowSession");
		expect(approvalShortcut("A", {}, false)).toBe("allowAlways");
		expect(approvalShortcut("A", { sessionOnly: true }, false)).toBeNull();
		expect(approvalShortcut("t", {}, false)).toBeNull();
		expect(approvalShortcut("d", {}, false)).toBeNull();
		expect(approvalShortcut("Escape", {}, false)).toBe("deny");
		expect(approvalShortcut("Enter", {}, true)).toBeNull();
		expect(approvalShortcut("Escape", {}, true)).toBe("deny");
	});
});
