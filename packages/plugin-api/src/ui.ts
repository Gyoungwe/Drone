/** Public Desktop UI bindings. Runtime services are provided by window.DroneUI. */
import type {
	ButtonHTMLAttributes,
	ComponentProps,
	ComponentType,
	MouseEventHandler,
	ReactNode,
	RefObject,
} from "react";
import type { AppUiPort, InstitutionalUiPort } from "./ui-ports.js";
import type {
	AvailableModel,
	ImageInput,
	KnowledgeFlow,
	KnowledgeSpecialistRole,
	KnowledgeUiEvent,
	KnowledgeUiPort,
	ModelPrefs,
	PromptIds,
	PromptReceipt,
	SessionMeta,
	SubagentThinkingLevel,
	TurnTiming,
	UIMessage,
	UiPluginAnchor,
	WorkbenchTask,
} from "./ui-wire.js";

/**
 * The plugin-owned knowledge contract lives in `plugin-api/knowledge.ts`.  A
 * name declared there is re-exported here so one name keeps one declaration;
 * the generated wire never restates a domain schema.  Names the wire already
 * publishes are omitted, because two export paths for one name would shadow.
 */
export type {
	KnowledgeBinding,
	KnowledgeGraph,
	KnowledgeGraphNode,
	KnowledgeGraphRelation,
	KnowledgeGraphRelationType,
	KnowledgeGraphSemantic,
	KnowledgeGraphView,
	KnowledgeIndexStatus,
	KnowledgeJob,
	KnowledgeLinkRef,
	KnowledgeNoteLinks,
	KnowledgeOverview,
	KnowledgePage,
	KnowledgeRecentNote,
	KnowledgeSpecialistMode,
	KnowledgeSpecialistSettings,
	WikiReviewItem,
} from "./knowledge.js";
export type { ArtifactContributionProps, ArtifactSurface } from "./ui-artifact.js";
export type { AppUiPort, InstitutionalSaveInput, InstitutionalUiPort } from "./ui-ports.js";
export type * from "./ui-wire.js";
export type * from "./ui-wire-daily.js";
export type * from "./ui-wire-knowledge.js";
export type * from "./ui-wire-review.js";
export type * from "./ui-wire-services.js";

/** Generic session actions preserve host session authorization and lifecycle boundaries. */
export interface SessionUiPort {
	/** Execute an installed extension command; unavailable commands never become model prompts. */
	command(sessionId: string, name: string, args?: string): Promise<PromptReceipt>;
	prompt(sessionId: string, text: string, images?: ImageInput[], ids?: PromptIds): Promise<PromptReceipt>;
}
export interface SessionUiBindings {
	sessions: SessionUiPort;
}
export type SessionMessagesHook = (sessionId: string | null) => readonly UIMessage[];

/** Safe renderer projection only; never a native SDK/RawMessage object. */
export interface ChatMessageProps {
	message: UIMessage;
	sessionId: string | null;
	agentActive: boolean;
	readOnly: boolean;
	streaming?: boolean;
	metaInGroup?: boolean;
	showActions?: boolean;
	turnTiming?: TurnTiming;
	turnStepCount?: number;
	/** Renders the host component directly, without entering this slot again. */
	renderDefault(): ReactNode;
}

/** Bound to the installed package by the desktop main process; callers cannot select another package. */
export interface PluginUiRuntimeClient {
	/** Cancellation revokes this invocation and waits for its running cleanup; sibling calls stay live. */
	invoke(operation: string, input: unknown, signal?: AbortSignal): Promise<unknown>;
	/** Content-free invalidation; unsubscribe when the consumer unmounts. */
	subscribe(listener: (event: { type: "changed"; revision: number }) => void): () => void;
}

/** Headless UI modules receive the same bound client as their React contributions. */
export interface PluginUiActivationContext {
	runtime: PluginUiRuntimeClient | undefined;
}

export type KnowledgeTab = "overview" | "network" | "reviews" | "settings";
export type KnowledgeSurfaceProps =
	| {
			kind: "settings";
			context?: {
				cwd: string | null;
				sessionId: string | null;
				tab?: "overview" | "settings" | "reviews" | "maintenance" | "semantic" | "topics";
				id?: string;
			};
			headless?: boolean;
			hideTabs?: boolean;
	  }
	| { kind: "note"; cwd: string | null; revision: number; path: string; onClose: () => void }
	| { kind: "flow"; sessionId: string | null }
	| { kind: "zotero" }
	| { kind: "institution" };

/** Selector snapshots are read-only; mutations use the explicitly exposed actions. */
export interface UiStoreBinding<State> {
	<Selected>(selector: (state: State) => Selected): Selected;
	getState(): State;
}
export interface KnowledgeDialogContext {
	cwd: string | null;
	sessionId: string | null;
	tab: "overview" | "reviews" | "maintenance";
	id?: string;
	note?: string;
	noteRevision?: number;
}
export interface KnowledgeReviewRequest {
	cwd: string;
	sessionId: string | null;
	id: string;
}
export interface KnowledgeStoreState {
	flows: Record<string, KnowledgeFlow>;
	revision: number;
	dialog: KnowledgeDialogContext | null;
	review: KnowledgeReviewRequest | null;
	reviewQueue: KnowledgeReviewRequest[];
	notice: Extract<KnowledgeUiEvent, { kind: "notice" }> | null;
	apply(event: KnowledgeUiEvent): void;
	invalidate(): void;
	open(context: KnowledgeDialogContext): void;
	openReview(request: KnowledgeReviewRequest): void;
	deferReview(): void;
	close(): void;
	dismiss(): void;
}
export interface KnowledgeSessionState {
	cwd: string | null;
	activeSessionId: string | null;
	sessions: SessionMeta[];
	models: AvailableModel[];
	/** 新建会话；解析为新会话 id（草稿或失败时为 undefined）。 */
	createSession(cwd?: string, replaceDraftId?: string): Promise<string | undefined>;
	createDraftSession(cwd?: string): void;
}
export interface KnowledgeSettingsState {
	modelPrefs: ModelPrefs | null;
	openWith(category?: "knowledge" | "zotero" | "models"): void;
	setOpen(open: boolean): void;
	setSubagentModel(agent: string, modelRef: string | null): Promise<void>;
	setSubagentThinking(agent: string, level: SubagentThinkingLevel | null): Promise<void>;
}
/** The knowledge receipt view only needs message kind and persisted task receipts. */
export interface KnowledgeTranscript {
	messages: { kind: string; taskView?: { tasks: WorkbenchTask[] } }[];
}
export interface KnowledgeTranscriptState {
	bySession: Record<string, KnowledgeTranscript>;
}
export interface KnowledgeNavigationState {
	knowledgeTab: KnowledgeTab;
	setKnowledgeTab(tab: KnowledgeTab | "home"): void;
	setView(view: "chat" | "knowledge"): void;
	openResourcePreview(input: { href: string; label?: string; cwd?: string }): void;
}
export interface KnowledgeDraft {
	text: string;
	images: ImageInput[];
	slashCommand: string | null;
	subagent: string | null;
	attachments: string[];
	quotes: string[];
}
export interface KnowledgeDraftState {
	updateDraft(key: string, updater: (draft: KnowledgeDraft) => KnowledgeDraft): void;
}
export interface KnowledgePluginEntry {
	id: string;
	pluginName: string;
	title: string;
	contribution: {
		pluginName: string;
		id: string;
		exportName: string;
		component: ComponentType<Record<string, never>>;
		anchor?: UiPluginAnchor;
		title?: string;
	};
}
export type KnowledgeRoadmapStatus = "ok" | "active" | "warn" | "blocked" | "skip";
export interface KnowledgeRoadmapNode {
	key: string;
	label: string;
	value?: string;
	status: KnowledgeRoadmapStatus;
	detail?: string;
}
export interface KnowledgeUiRegions {
	AppBackground: "app.background";
	AppOverlay: "app.overlay";
	CornerTopLeft: "chat.corner.top-left";
	CornerTopRight: "chat.corner.top-right";
	CornerBottomLeft: "chat.corner.bottom-left";
	CornerBottomRight: "chat.corner.bottom-right";
	DiffSidebar: "chat.diff-sidebar";
	SettingsPanel: "settings.panel";
	PanelTab: "panel.tab";
	RailView: "rail.view";
	KnowledgeTab: "knowledge.tab";
	KnowledgePage: "knowledge.page";
	KnowledgeSurface: "knowledge.surface";
	HomeSection: "home.section";
	SkillsSection: "skills.section";
	ArtifactContribution: "panel.artifact.contribution";
}
export type KnowledgeUiRegion = KnowledgeUiRegions[keyof KnowledgeUiRegions];
export interface KnowledgeUiBindings {
	components: {
		Button: ComponentType<
			ButtonHTMLAttributes<HTMLButtonElement> & {
				variant?: "ghost" | "primary" | "secondary" | "danger";
				size?: "sm" | "md";
				tone?: "default" | "danger";
			}
		>;
		StatePanel: ComponentType<{
			kind?: "empty" | "loading" | "error";
			title: ReactNode;
			hint?: ReactNode;
			action?: ReactNode;
			compact?: boolean;
			className?: string;
			testId?: string;
		}>;
		Switch: ComponentType<
			Omit<ComponentProps<"button">, "children" | "onClick" | "role" | "type"> & {
				checked: boolean;
				indeterminate?: boolean;
				onCheckedChange(checked: boolean): void;
			}
		>;
		ActionSurface: ComponentType<{
			children: ReactNode;
			ariaLabel: string;
			contentRef?: RefObject<HTMLDivElement | null>;
			tone?: "accent" | "warn" | "danger";
			width?: "compact" | "standard" | "wide";
			height?: "fill" | "fit";
			testId?: string;
			onBackdropMouseDown?: MouseEventHandler<HTMLDivElement>;
			onEscape?: () => void;
			restoreFocus?: boolean;
		}>;
		PageHeader: ComponentType<{
			title: ReactNode;
			description?: ReactNode;
			actions?: ReactNode;
			tabs?: ReactNode;
		}>;
		Markdown: ComponentType<{ text: string; streaming?: boolean; onLink?: (href: string) => void }>;
		ChevronDownIcon: ComponentType<{ size?: number; className?: string }>;
		ObsidianIcon: ComponentType<{ size?: number; className?: string }>;
		RoadmapLane: ComponentType<{ nodes: KnowledgeRoadmapNode[]; testId?: string; ariaLabel?: string }>;
		PluginEntryHost: ComponentType<{
			entry: KnowledgePluginEntry;
			fallback?: ReactNode;
			props?: Record<string, unknown>;
		}>;
	};
	hooks: {
		useSessionMessages: SessionMessagesHook;
		usePluginRuntime(): PluginUiRuntimeClient;
		useAgentActive(sessionId: string | null): boolean;
		usePluginEntries(region: KnowledgeUiRegion): KnowledgePluginEntry[];
		useLanguage(): "zh" | "en";
		useT(): (
			key:
				| "workbench.wikiReport"
				| "workbench.wikiDescription"
				| "workbench.openInWiki"
				| "workbench.stage.completed"
				| "workbench.stage.inProgress"
				| "workbench.stage.pending",
			params?: Record<string, string | number>,
		) => string;
	};
	helpers: {
		openExternal(url: string): Promise<void>;
		openResourceExternal(target: string, cwd?: string): Promise<void>;
		isDraftSessionId(sessionId: string | null | undefined): boolean;
		selectTranscript(state: KnowledgeTranscriptState, sessionId: string | null): KnowledgeTranscript;
		pushToast(
			severity: "error" | "warning" | "info",
			titleKey: "toast.knowledgeSetupFailed",
			detail?: string,
		): void;
		relativeTime(ms: number, language: "zh" | "en", now?: number): string;
		taskArtifactLinks(task: WorkbenchTask): { path: string; href: string; state: string }[];
		roadmapStatus(state: string): KnowledgeRoadmapStatus;
		legacyEvidenceNotice(text: string): string | null;
		COMPOSER_FOCUS_EVENT: "pi:composer-focus";
		PROTECTED_KNOWLEDGE_AGENTS: readonly {
			readonly role: KnowledgeSpecialistRole;
			readonly name: string;
			readonly label: string;
			readonly description: string;
			readonly permissions: readonly string[];
			readonly maxTurns: number;
			readonly maxTokens: number;
		}[];
		SUBAGENT_THINKING_LEVELS: readonly SubagentThinkingLevel[];
		UI_REGIONS: KnowledgeUiRegions;
	};
	stores: {
		createPluginStore: PluginStoreCreator;
		useKnowledgeStore: UiStoreBinding<KnowledgeStoreState>;
		useSessionsStore: UiStoreBinding<KnowledgeSessionState>;
		useSettingsStore: UiStoreBinding<KnowledgeSettingsState>;
		useTranscriptStore: UiStoreBinding<KnowledgeTranscriptState>;
		useUiStore: UiStoreBinding<KnowledgeNavigationState>;
		useDraftStore: UiStoreBinding<KnowledgeDraftState>;
	};
}
export interface DroneUiRuntime extends KnowledgeUiBindings, SessionUiBindings {
	version: 1;
	knowledge: KnowledgeUiPort;
	app: AppUiPort;
	institutional: InstitutionalUiPort;
}

/** Plugin-owned state only; creating a store grants no host data or runtime authority. */
export interface PluginStoreApi<State> {
	setState(
		partial: State | Partial<State> | ((state: State) => State | Partial<State>),
		replace?: false,
	): void;
	setState(state: State | ((state: State) => State), replace: true): void;
	getState(): State;
	getInitialState(): State;
	/** Imperative subscribers must call the returned cleanup when their owner stops. */
	subscribe(listener: (state: State, previousState: State) => void): () => void;
}

export interface PluginStore<State> extends PluginStoreApi<State> {
	/**
	 * Select existing slices or memoized values: unchanged selections must retain
	 * their reference. This React hook releases its subscription on unmount.
	 */
	<Selected>(selector: (state: State) => Selected): Selected;
}

/** Create once per plugin owner, outside render; each call returns an independent store/hook. */
export type PluginStoreCreator = <State>(
	initialize: (
		set: PluginStoreApi<State>["setState"],
		get: PluginStoreApi<State>["getState"],
		store: PluginStoreApi<State>,
	) => State,
) => PluginStore<State>;
