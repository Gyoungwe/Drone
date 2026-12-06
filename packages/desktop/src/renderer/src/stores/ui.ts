import { create } from "zustand";

/** 主区视图：聊天 / 空间（项目）/ 知识库（全屏视图，不再是弹窗）/ 插件贡献的全屏视图（rail.view，挂钩 4） */
export type AppView =
	| "chat"
	| "projects"
	| "literature"
	| "knowledge"
	| "skills"
	| "hosts"
	| "bots"
	| "memory"
	| "schedule"
	| "mobile"
	| `plugin:${string}`;

/** Capability pages own their configuration drawers; settings keeps only preferences. */
type CapabilityDrawer =
	| "skills"
	| "mcp"
	| "extensions"
	| "uiPlugins"
	| "zotero"
	| "institutional"
	| "knowledge";

export type CorePanelTab = "tasks" | "process" | "artifacts" | "subagents" | "compute";
export type PanelTab = CorePanelTab | `plugin:${string}`;

export interface LiteratureReaderTarget {
	path: string;
	title?: string;
	page?: number;
	cwd?: string;
	nonce: number;
}

/** chip → 面板跳转目标 */
export interface ResourcePreviewTarget {
	href: string;
	fragment?: string;
	label?: string;
	cwd?: string;
	/** 只在 cwd 里打开（来自 bot 文字的路径一律带上；主进程按真实路径核对，不出工作目录）。 */
	confineToCwd?: boolean;
}

interface UiStore {
	view: AppView;
	setView: (view: AppView) => void;
	capabilityDrawer: CapabilityDrawer | null;
	setCapabilityDrawer: (drawer: CapabilityDrawer | null) => void;

	panelOpen: boolean;
	panelTab: PanelTab;
	setPanelOpen: (open: boolean, agentActive?: boolean) => void;
	openPanel: (tab: PanelTab) => void;

	/** 当前资源预览 */
	resourcePreview: ResourcePreviewTarget | null;
	openResourcePreview: (target: ResourcePreviewTarget) => void;
	clearResourcePreview: () => void;
	/** 兼容旧调用（待 T856 退役 TurnFooter 后收口） */
	showDiffSidebar: () => void;
	setDiffFocus: (_sectionKey: string) => void;
	focusProcessTurn: (_turnIndex: number) => void;

	/** 从对话右栏预览一键跳入专职文献阅读台精读 */
	literatureTarget: LiteratureReaderTarget | null;
	openLiteratureReader: (target: Omit<LiteratureReaderTarget, "nonce">) => void;
	clearLiteratureTarget: () => void;
}

export const useUiStore = create<UiStore>((set) => ({
	view: "chat",
	setView: (view) => set({ view }),
	capabilityDrawer: null,
	setCapabilityDrawer: (capabilityDrawer) => set({ capabilityDrawer }),

	panelOpen: true,
	panelTab: "tasks",
	setPanelOpen: (open) => set({ panelOpen: open }),
	openPanel: (tab) => set({ panelOpen: true, panelTab: tab }),

	resourcePreview: null,
	openResourcePreview: (target) => set({ panelOpen: true, panelTab: "process", resourcePreview: target }),
	clearResourcePreview: () => set({ resourcePreview: null }),
	showDiffSidebar: () => set({ panelOpen: true, panelTab: "process", resourcePreview: null }),
	setDiffFocus: () => set({ panelOpen: true, panelTab: "process", resourcePreview: null }),
	focusProcessTurn: () => set({ panelOpen: true, panelTab: "process" }),

	literatureTarget: null,
	openLiteratureReader: (target) =>
		set((state) => ({
			view: "literature",
			literatureTarget: { ...target, nonce: (state.literatureTarget?.nonce ?? 0) + 1 },
		})),
	clearLiteratureTarget: () => set({ literatureTarget: null }),
}));
