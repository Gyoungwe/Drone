// @vitest-environment jsdom
import type {
	MemoryEntries,
	MemoryEntryView,
	ProjectAgentsFile,
	ProjectMeta,
	SessionMeta,
} from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { setDailyDirForTest } from "../../lib/daily";
import { useAskCountsStore } from "../../stores/ask-counts";
import { useProjectTrustStore } from "../../stores/project-trust";
import { useProjectsStore } from "../../stores/projects";
import { useSessionsStore } from "../../stores/sessions";
import { useToastsStore } from "../../stores/toasts";
import { useUiStore } from "../../stores/ui";
import { useConfirmStore } from "../confirm-store";
import { useKnowledgeTarget } from "../knowledge/memory-target";
import { useSidebarPrefs } from "../sidebar-prefs";
import { ProjectsView } from "./ProjectsView";
import { useProjectSpaceStore } from "./use-project-meta";

vi.stubGlobal("React", React);

const NOW = Date.now();
const session = (id: string, cwd: string, name: string, at = NOW): SessionMeta => ({
	sessionId: id,
	sessionFile: `/s/${id}.jsonl`,
	cwd,
	name,
	active: false,
	messageCount: 3,
	createdAt: at,
});
const memoryEntry = (title: string): MemoryEntryView => ({
	ref: { layer: "project", kind: "file", file: `${title}.md` },
	layer: "project",
	kind: "file",
	title,
	description: "",
	body: "",
	type: "project",
	author: "user",
	authorKind: "user",
	claim: "fact",
	legacy: false,
	reviewAs: "fact",
	externallyModified: false,
	userEdited: false,
});

const sessions = [
	session("a1", "/work/alpha", "单细胞聚类"),
	session("a2", "/work/alpha", "差异表达", NOW - 1000),
	session("a3", "/work/alpha", "通路富集", NOW - 2000),
	session("b1", "/work/beta", "审稿返修"),
];
const agentsFile = (text: string | null, extra: Partial<ProjectAgentsFile> = {}): ProjectAgentsFile => ({
	trusted: true,
	exists: text !== null,
	tooLarge: false,
	text: text ?? "",
	...extra,
});
const trusted = { trusted: true, decision: true, protectedResources: true };
const memory: MemoryEntries = {
	projectAvailable: true,
	project: [memoryEntry("参考基因组 GRCh38")],
	global: [],
};

function makePi() {
	return {
		listAllSessions: vi.fn(async () => sessions),
		getDailyDir: vi.fn(async () => "/home/.drone/daily"),
		memoryEntries: vi.fn(async (): Promise<MemoryEntries> => memory),
		getProjectTrust: vi.fn(async () => trusted),
		reviewProjectTrust: vi.fn(async () => trusted),
		ensureProjectTrust: vi.fn(async () => true),
		readProjectAgents: vi.fn(async (): Promise<ProjectAgentsFile> => agentsFile("# 研究口径\n只用 GRCh38")),
		writeProjectAgents: vi.fn(async (_cwd: string, text: string) => agentsFile(text)),
		getProjectMeta: vi.fn(async (_cwd: string): Promise<ProjectMeta> => ({})),
		setProjectMeta: vi.fn(async (_cwd: string, patch: ProjectMeta): Promise<ProjectMeta> => patch),
		addProject: vi.fn(async (cwd: string) => ({
			root: cwd,
			roster: { projects: [cwd], legacyImported: true },
		})),
		fileAction: vi.fn(async () => null),
		listBots: vi.fn(async () => []),
		listBotRuns: vi.fn(async () => ({ runs: [] })),
		pickDirectory: vi.fn(async (): Promise<string | null> => null),
		deleteSession: vi.fn(async () => undefined),
	};
}
/** 每个用例换一份新的假宿主 */
const host = { pi: makePi() };

beforeEach(() => {
	localStorage.clear();
	host.pi = makePi();
	vi.stubGlobal("pi", host.pi);
	useI18nStore.setState({ language: "zh" });
	setDailyDirForTest("/home/.drone/daily");
	useProjectTrustStore.setState({ states: {} });
	useProjectSpaceStore.setState({ meta: {}, pending: {}, archived: {}, migration: "idle" });
	useConfirmStore.setState({ pending: null });
	useToastsStore.setState({ toasts: [] });
	useAskCountsStore.setState({ bySession: { a1: 1 } });
	useProjectsStore.setState({ allSessions: sessions, loaded: true, selectedCwd: "/work/alpha", search: "" });
	useUiStore.getState().setView("projects");
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

const tab = (name: string) => fireEvent.click(screen.getByRole("tab", { name }));

describe("V2 项目空间：左栏与会话", () => {
	it("左栏分进行中的课题与常驻空间，日常空间没有会话也常在", async () => {
		render(<ProjectsView />);
		const items = await screen.findAllByTestId("v2-proj-item");
		expect(items.map((el) => el.textContent)).toEqual(["alpha3", "beta1", "日常0"]);
		expect(screen.getByText("进行中的课题")).toBeTruthy();
		expect(screen.getByText("常驻空间")).toBeTruthy();
	});

	it("筛选「进行 / 待回复」只留等你回复的会话，搜索按名称过滤", async () => {
		render(<ProjectsView />);
		const list = await screen.findByTestId("v2-proj-sessions");
		expect(within(list).getAllByTestId("v2-proj-session")).toHaveLength(3);
		fireEvent.click(within(list).getByRole("button", { name: /进行 \/ 待回复/ }));
		expect(
			within(list)
				.getAllByTestId("v2-proj-session")
				.map((el) => el.textContent),
		).toEqual([expect.stringContaining("单细胞聚类")]);
		fireEvent.click(within(list).getByRole("button", { name: /全部/ }));
		fireEvent.change(within(list).getByRole("searchbox"), { target: { value: "富集" } });
		expect(
			within(list)
				.getAllByTestId("v2-proj-session")
				.map((el) => el.textContent),
		).toEqual([expect.stringContaining("通路富集")]);
		fireEvent.change(within(list).getByRole("searchbox"), { target: { value: "没有这个" } });
		expect(within(list).getByTestId("v2-proj-sessions-empty").textContent).toContain("没有匹配");
	});

	it("「在此项目新建会话」起草稿并切到聊天；「进入会话」打开后切到聊天", async () => {
		const createDraftSession = vi.fn();
		const openSession = vi.fn(async () => undefined);
		useSessionsStore.setState({ createDraftSession });
		useProjectsStore.setState({ openSession });
		render(<ProjectsView />);
		fireEvent.click(await screen.findByRole("button", { name: /在此项目新建会话/ }));
		expect(createDraftSession).toHaveBeenCalledWith("/work/alpha");
		expect(useUiStore.getState().view).toBe("chat");
		useUiStore.getState().setView("projects");
		const rows = await screen.findAllByTestId("v2-proj-session");
		fireEvent.click(within(rows[1] as HTMLElement).getByRole("button", { name: "进入会话" }));
		await waitFor(() => expect(useUiStore.getState().view).toBe("chat"));
		expect(openSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "a2" }));
	});

	it("会话读取失败时说出原因并可重试，不显示成「没有会话」", async () => {
		host.pi.listAllSessions.mockRejectedValueOnce(new Error("disk offline"));
		render(<ProjectsView />);
		expect((await screen.findByTestId("v2-proj-load-error")).textContent).toContain("disk offline");
	});
});

describe("V2 项目空间：降级空状态与跳转", () => {
	it("交付汇总、知识资料如实显示空状态；项目记忆接真实数据", async () => {
		render(<ProjectsView />);
		expect((await screen.findByTestId("v2-proj-deliveries-empty")).textContent).toContain("还没接");
		expect(within(screen.getByTestId("v2-proj-kpis")).getByText("待接知识扩展")).toBeTruthy();
		tab("资料与记忆");
		expect(screen.getByTestId("v2-proj-docs-pending").textContent).toContain("待接知识扩展");
		expect(await screen.findByText("参考基因组 GRCh38")).toBeTruthy();
		expect(host.pi.memoryEntries).toHaveBeenCalledWith("/work/alpha");
	});

	it("「打开 Wiki 图谱」带着本项目与 Wiki 层切到知识页", async () => {
		render(<ProjectsView />);
		tab("资料与记忆");
		fireEvent.click(screen.getByRole("button", { name: /打开 Wiki 图谱/ }));
		expect(useUiStore.getState().view).toBe("knowledge");
		expect(useKnowledgeTarget.getState()).toMatchObject({ cwd: "/work/alpha", layer: "wiki" });
	});

	it("日常空间没有项目层记忆，写清楚只用全局记忆", async () => {
		host.pi.memoryEntries.mockResolvedValue({ projectAvailable: false, project: null, global: [] });
		useProjectsStore.setState({ selectedCwd: "/home/.drone/daily" });
		render(<ProjectsView />);
		tab("资料与记忆");
		expect((await screen.findByTestId("v2-proj-memory-empty")).textContent).toContain("全局记忆");
	});
});

const toastTitles = () => useToastsStore.getState().toasts.map((toast) => toast.titleKey);

describe("V2 项目空间：AGENTS.md 与信任", () => {
	it("浏览只做只读查询：不弹信任窗、不写任何东西", async () => {
		render(<ProjectsView />);
		tab("工作区配置");
		await screen.findByTestId("v2-proj-agents-text");
		tab("概览与会话");
		tab("资料与记忆");
		expect(host.pi.getProjectTrust).toHaveBeenCalledWith("/work/alpha");
		expect(host.pi.ensureProjectTrust).not.toHaveBeenCalled();
		expect(host.pi.reviewProjectTrust).not.toHaveBeenCalled();
		expect(host.pi.writeProjectAgents).not.toHaveBeenCalled();
		expect(host.pi.setProjectMeta).not.toHaveBeenCalled();
		expect(localStorage.getItem("drone.v2.projects")).toBeNull();
	});

	it("文件存在：经后端读出 AGENTS.md 内容，可用默认编辑器打开", async () => {
		render(<ProjectsView />);
		tab("工作区配置");
		expect((await screen.findByTestId("v2-proj-agents-text")).textContent).toContain("只用 GRCh38");
		expect(host.pi.readProjectAgents).toHaveBeenCalledWith("/work/alpha");
		fireEvent.click(screen.getByRole("button", { name: "用默认编辑器打开" }));
		expect(host.pi.fileAction).toHaveBeenCalledWith("openDefault", "AGENTS.md", "/work/alpha", null);
	});

	it("文件不存在：空状态，可以「编辑」新建", async () => {
		host.pi.readProjectAgents.mockResolvedValue(agentsFile(null));
		render(<ProjectsView />);
		tab("工作区配置");
		expect((await screen.findByTestId("v2-proj-agents-missing")).textContent).toContain("还没有 AGENTS.md");
		expect(screen.getByRole("button", { name: "编辑" })).toBeTruthy();
	});

	it("超过 64 KB：不显示正文、不能编辑，只给编辑器打开", async () => {
		host.pi.readProjectAgents.mockResolvedValue(agentsFile(null, { exists: true, tooLarge: true }));
		render(<ProjectsView />);
		tab("工作区配置");
		expect((await screen.findByTestId("v2-proj-agents-tooLarge")).textContent).toContain("64 KB");
		expect(screen.queryByRole("button", { name: "编辑" })).toBeNull();
		expect(screen.getByRole("button", { name: "用默认编辑器打开" })).toBeTruthy();
	});

	it("未信任：只读提示、没有编辑；「复核信任…」才走信任确认", async () => {
		host.pi.getProjectTrust.mockResolvedValue({ trusted: false, decision: false, protectedResources: true });
		host.pi.readProjectAgents.mockResolvedValue(agentsFile(null, { trusted: false }));
		render(<ProjectsView />);
		tab("工作区配置");
		expect(await screen.findByTestId("v2-proj-agents-untrusted")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "编辑" })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "复核信任…" }));
		await waitFor(() => expect(host.pi.reviewProjectTrust).toHaveBeenCalledWith("/work/alpha"));
	});
});

describe("V2 项目空间：编辑 AGENTS.md", () => {
	it("保存前二次确认并写明会读进每次会话的上下文；取消不写，确认后写入并显示回读内容", async () => {
		render(<ProjectsView />);
		tab("工作区配置");
		fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
		fireEvent.change(screen.getByTestId("v2-proj-agents-editor"), { target: { value: "# 新口径" } });
		fireEvent.click(screen.getByRole("button", { name: "保存" }));
		await waitFor(() => expect(useConfirmStore.getState().pending?.body).toContain("每次会话的上下文"));
		useConfirmStore.getState().settle(false);
		await waitFor(() => expect(useConfirmStore.getState().pending).toBeNull());
		expect(host.pi.writeProjectAgents).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "保存" }));
		await waitFor(() => expect(useConfirmStore.getState().pending).not.toBeNull());
		useConfirmStore.getState().settle(true);
		expect((await screen.findByTestId("v2-proj-agents-text")).textContent).toBe("# 新口径");
		expect(host.pi.writeProjectAgents).toHaveBeenCalledExactlyOnceWith("/work/alpha", "# 新口径");
	});

	it("写入被拒：给出提示并留在编辑态", async () => {
		host.pi.writeProjectAgents.mockRejectedValue(new Error("项目未信任，不能写 AGENTS.md"));
		render(<ProjectsView />);
		tab("工作区配置");
		fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
		fireEvent.click(screen.getByRole("button", { name: "保存" }));
		await waitFor(() => expect(useConfirmStore.getState().pending).not.toBeNull());
		useConfirmStore.getState().settle(true);
		await waitFor(() => expect(toastTitles()).toContain("contextMenu.failed"));
		expect(screen.getByTestId("v2-proj-agents-editor")).toBeTruthy();
	});
});

describe("V2 项目空间：课题元数据走后端", () => {
	it("从后端读出简介并显示；失焦后写回后端", async () => {
		host.pi.getProjectMeta.mockResolvedValue({ description: "纤维化微环境" });
		render(<ProjectsView />);
		tab("工作区配置");
		const input = await screen.findByDisplayValue("纤维化微环境");
		fireEvent.change(input, { target: { value: "细胞互作" } });
		fireEvent.blur(input);
		await waitFor(() =>
			expect(host.pi.setProjectMeta).toHaveBeenCalledWith("/work/alpha", { description: "细胞互作" }),
		);
		expect(localStorage.getItem("drone.v2.projects")).toBeNull();
	});

	it("写入失败给出提示，保留草稿", async () => {
		host.pi.setProjectMeta.mockRejectedValue(new Error("项目未信任"));
		render(<ProjectsView />);
		tab("工作区配置");
		const input = await screen.findByRole("textbox", { name: "一句话简介" });
		fireEvent.change(input, { target: { value: "草稿" } });
		fireEvent.blur(input);
		await waitFor(() => expect(toastTitles()).toContain("contextMenu.failed"));
		expect((input as HTMLInputElement).value).toBe("草稿");
	});

	it("日常空间不存课题元数据：不读不写，只给说明", async () => {
		useProjectsStore.setState({ selectedCwd: "/home/.drone/daily" });
		render(<ProjectsView />);
		tab("工作区配置");
		expect(await screen.findByTestId("v2-proj-daily-meta")).toBeTruthy();
		expect(host.pi.getProjectMeta).not.toHaveBeenCalledWith("/home/.drone/daily");
		expect(screen.queryByRole("textbox", { name: "一句话简介" })).toBeNull();
	});
});

describe("V2 项目空间：归档与新建", () => {
	it("归档要二次确认；取消不改任何东西，确认后只收进「已归档」，不删文件或会话", async () => {
		render(<ProjectsView />);
		tab("工作区配置");
		fireEvent.click(await screen.findByRole("button", { name: "归档课题" }));
		await waitFor(() => expect(useConfirmStore.getState().pending).not.toBeNull());
		useConfirmStore.getState().settle(false);
		await waitFor(() => expect(useConfirmStore.getState().pending).toBeNull());
		expect(localStorage.getItem("drone.v2.projects")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "归档课题" }));
		await waitFor(() => expect(useConfirmStore.getState().pending).not.toBeNull());
		useConfirmStore.getState().settle(true);
		expect((await screen.findAllByText("已归档")).length).toBeGreaterThan(0);
		expect(screen.getByRole("button", { name: "恢复" })).toBeTruthy();
		expect(JSON.parse(localStorage.getItem("drone.v2.projects") ?? "{}").archived).toHaveProperty(
			"/work/alpha",
		);
		expect(host.pi.deleteSession).not.toHaveBeenCalled();
		expect(host.pi.fileAction).not.toHaveBeenCalled();
		expect(useProjectsStore.getState().allSessions).toHaveLength(4);
	});

	it("新建：项目名册登记失败给出提示，什么都不写", async () => {
		host.pi.pickDirectory.mockResolvedValue("/work/gamma");
		host.pi.addProject.mockRejectedValue(new Error("不能添加日常空间"));
		render(<ProjectsView />);
		fireEvent.click(await screen.findByRole("button", { name: /新建$/ }));
		const dialog = await screen.findByTestId("v2-proj-create");
		fireEvent.change(within(dialog).getByLabelText("一句话简介"), { target: { value: "简介" } });
		fireEvent.click(within(dialog).getByRole("button", { name: "选择文件夹…" }));
		await waitFor(() => expect(toastTitles()).toContain("workbench.v2Projects.createFailed"));
		expect(host.pi.setProjectMeta).not.toHaveBeenCalled();
		expect(screen.getByTestId("v2-proj-create")).toBeTruthy();
	});

	it("新建：登记成功且已信任后把简介写进后端元数据", async () => {
		host.pi.pickDirectory.mockResolvedValue("/work/gamma");
		render(<ProjectsView />);
		fireEvent.click(await screen.findByRole("button", { name: /新建$/ }));
		const dialog = await screen.findByTestId("v2-proj-create");
		fireEvent.change(within(dialog).getByLabelText("一句话简介"), { target: { value: "简介" } });
		fireEvent.click(within(dialog).getByRole("button", { name: "选择文件夹…" }));
		await waitFor(() =>
			expect(host.pi.setProjectMeta).toHaveBeenCalledWith("/work/gamma", { description: "简介" }),
		);
		expect(host.pi.addProject).toHaveBeenCalledWith("/work/gamma");
		expect(toastTitles()).toContain("workbench.v2Projects.created");
	});

	it("新建：模板标「即将支持」；只走 addProject，取消选文件夹什么都不写", async () => {
		render(<ProjectsView />);
		fireEvent.click(await screen.findByRole("button", { name: /新建$/ }));
		const dialog = await screen.findByTestId("v2-proj-create");
		expect(within(dialog).getByText("即将支持")).toBeTruthy();
		fireEvent.click(within(dialog).getByRole("button", { name: "选择文件夹…" }));
		await waitFor(() => expect(host.pi.pickDirectory).toHaveBeenCalled());
		expect(localStorage.getItem("drone.v2.projects")).toBeNull();
	});
});

describe("V2 项目空间：新建选到已有课题", () => {
	it("只切过去，不拿弹窗里的名称和简介覆盖它原有的设置", async () => {
		host.pi.pickDirectory.mockResolvedValue("/work/beta");
		render(<ProjectsView />);
		fireEvent.click(await screen.findByRole("button", { name: /新建$/ }));
		const dialog = await screen.findByTestId("v2-proj-create");
		fireEvent.change(within(dialog).getByLabelText("课题名称"), { target: { value: "新名字" } });
		fireEvent.change(within(dialog).getByLabelText("一句话简介"), { target: { value: "新简介" } });
		fireEvent.click(within(dialog).getByRole("button", { name: "选择文件夹…" }));
		await waitFor(() => expect(toastTitles()).toContain("workbench.v2Projects.createExisting"));
		expect(useProjectsStore.getState().selectedCwd).toBe("/work/beta");
		expect(host.pi.setProjectMeta).not.toHaveBeenCalled();
		expect(useSidebarPrefs.getState().aliases["/work/beta"]).toBeUndefined();
		expect(screen.queryByTestId("v2-proj-create")).toBeNull();
	});
});
