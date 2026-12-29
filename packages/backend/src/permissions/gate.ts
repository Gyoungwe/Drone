import type {
	PermissionAnswer,
	PermissionRequest,
	PermissionRequestKind,
	PermissionResolved,
	PermissionSessionScope,
	SessionRequestSource,
} from "@drone/shared";
import type {
	ApprovalScenario,
	ContextualApprovalOption,
	PermissionContextualOutcome,
	PermissionCredentialContext,
	PermissionResourceProposalContext,
} from "@gyoungwe/drone-contracts/permissions";

export type PermissionResponder = (req: PermissionRequest) => void;

/** 权限请求附加元数据（内置权限门控扩展专用；其余扩展 confirm 不带） */
export interface PermissionRequestMeta {
	kind: PermissionRequestKind;
	/**
	 * 必须让用户当场看到并回答：不走任何「记住」捷径，也不被同标题的记忆连带放行；
	 * 没有可弹窗的界面时直接拒绝。
	 */
	explicit?: boolean;
	/** 最多记到本会话：「本项目总是」也只在本会话内放行这一条完整命令，不写进项目记忆（T674 固定清单；T677 待确认段对应多个键或切不开的链式命令）。 */
	sessionOnly?: boolean;
	sessionScope?: PermissionSessionScope;
	source?: SessionRequestSource;
	scenario?: ApprovalScenario;
	intentSummary?: string;
	options?: readonly ContextualApprovalOption[];
	allowDenyFeedback?: boolean;
	credentialContext?: PermissionCredentialContext;
	resourceProposalContext?: PermissionResourceProposalContext;
	mcpServer?: string;
	mcpTool?: string;
	mcpReadOnly?: boolean;
	irreversible?: boolean;
	protectedWrite?: boolean;
	projectName?: string;
	onContextualOutcome?: (outcome: PermissionContextualOutcome) => void;
}

let nextId = 0;

const EXPLICIT_ONLY_SCENARIOS = new Set<ApprovalScenario>([
	"bash_irreversible",
	"protected_write",
	"bot_definition",
	"ui_customization",
]);

function isExplicitOnlyMeta(meta: PermissionRequestMeta | undefined): boolean {
	return Boolean(
		meta &&
			(meta.explicit ||
				meta.irreversible ||
				meta.protectedWrite ||
				(meta.scenario && EXPLICIT_ONLY_SCENARIOS.has(meta.scenario))),
	);
}

/**
 * 权限确认门控：将 pi 扩展的 uiContext.confirm 桥接为 permission_request 事件。
 * 三种记法：只这一次；本会话（同 title 自动通过，内存，dispose 即关会话时失效）；
 * 本项目总是（会话内同本会话 + 由宿主落 workspaces.json，sessionOnly 时不落盘）。
 */
export class PermissionGate {
	private readonly pending = new Map<
		string,
		{ resolve: (answer: boolean) => void; cleanup: () => void; message: string; meta?: PermissionRequestMeta }
	>();
	private readonly titles = new Map<string, string>();
	private readonly sessionAllowed = new Set<string>();

	private sessionId = "";

	constructor(
		private readonly onRequest: PermissionResponder,
		private readonly onCanceled?: (result: PermissionResolved) => void,
		/** 是否有界面在接收确认请求（缺省视为有）。 */
		private readonly canAsk?: () => boolean,
	) {}

	/** 会话创建后才能确定 sessionId，创建后绑定 */
	bindSession(sessionId: string): void {
		this.sessionId = sessionId;
	}

	/** 实现 ExtensionUIContext.confirm 的语义；meta 由内置权限扩展携带（kind/sessionOnly） */
	confirm(
		title: string,
		message: string,
		meta?: PermissionRequestMeta,
		signal?: AbortSignal,
	): Promise<boolean> {
		if (signal?.aborted) return Promise.resolve(false);
		const explicitOnly = isExplicitOnlyMeta(meta);
		if (!explicitOnly && this.sessionAllowed.has(title)) {
			return Promise.resolve(true);
		}
		if (this.canAsk && !this.canAsk()) return Promise.resolve(false);
		const id = `perm-${this.sessionId}-${nextId++}`;
		return new Promise<boolean>((resolve) => {
			const cancel = () => {
				if (!this.pending.has(id)) return;
				this.pending.delete(id);
				this.titles.delete(id);
				cleanup();
				resolve(false);
				this.onCanceled?.({ sessionId: this.sessionId, requestId: id, answered: false });
			};
			const cleanup = () => signal?.removeEventListener("abort", cancel);
			this.pending.set(id, { resolve, cleanup, message, meta });
			signal?.addEventListener("abort", cancel, { once: true });
			this.titles.set(id, title);
			this.onRequest({
				id,
				sessionId: this.sessionId,
				title,
				message,
				kind: meta?.kind ?? "other",
				...(meta?.source ? { source: meta.source } : {}),
				...(meta?.sessionScope ? { sessionScope: meta.sessionScope } : {}),
				...(meta?.sessionOnly ? { sessionOnly: true } : {}),
				...(meta?.explicit ? { explicit: true } : {}),
			});
		});
	}

	/** 未决请求信息（宿主处理 allowAlways 持久化用） */
	getRequest(requestId: string): { title: string; meta?: PermissionRequestMeta } | undefined {
		if (!this.pending.has(requestId)) return undefined;
		return { title: this.titles.get(requestId) ?? "", meta: this.pending.get(requestId)?.meta };
	}

	/** 全部未决请求的只读快照。 */
	listPending(): PermissionRequest[] {
		return [...this.pending.entries()].map(([id, entry]) => ({
			id,
			sessionId: this.sessionId,
			title: this.titles.get(id) ?? "",
			message: entry.message,
			kind: entry.meta?.kind ?? "other",
			...(entry.meta?.source ? { source: entry.meta.source } : {}),
			...(entry.meta?.sessionScope ? { sessionScope: entry.meta.sessionScope } : {}),
			...(entry.meta?.sessionOnly ? { sessionOnly: true } : {}),
			...(entry.meta?.explicit ? { explicit: true } : {}),
		}));
	}

	/** 请求所属会话（持久化定位项目根用） */
	getSessionId(): string {
		return this.sessionId;
	}

	/** 回答一条请求；本会话/本项目总是会记住标题，并放行排队中的同标题请求（bot 定义确认不记）。 */
	respond(requestId: string, answer: PermissionAnswer): void {
		const entry = this.pending.get(requestId);
		if (!entry) return;
		const title = this.titles.get(requestId) ?? "";
		this.pending.delete(requestId);
		this.titles.delete(requestId);
		entry.cleanup();
		entry.resolve(answer !== "deny");
		if ((answer !== "allowSession" && answer !== "allowAlways") || !title || isExplicitOnlyMeta(entry.meta)) {
			return;
		}
		this.sessionAllowed.add(title);
		for (const [id, queued] of this.pending) {
			if (isExplicitOnlyMeta(queued.meta) || this.titles.get(id) !== title) continue;
			this.pending.delete(id);
			this.titles.delete(id);
			queued.cleanup();
			queued.resolve(true);
		}
	}

	/** 撤销已记住的标题（「本项目总是允许」逐条撤销时同步本会话：之后同标题的调用重新询问） */
	forget(title: string): void {
		this.sessionAllowed.delete(title);
	}

	/** 立即取消该会话所有挂起的确认请求（保留本会话已记住规则），并通知前端关闭审批卡片。 */
	cancelPending(): number {
		const entries = [...this.pending.entries()];
		if (entries.length === 0) return 0;
		this.pending.clear();
		this.titles.clear();
		for (const [id, { resolve, cleanup }] of entries) {
			cleanup();
			resolve(false);
			this.onCanceled?.({ sessionId: this.sessionId, requestId: id, answered: false });
		}
		return entries.length;
	}

	dispose(): void {
		this.sessionAllowed.clear();
		for (const { resolve, cleanup } of this.pending.values()) {
			cleanup();
			resolve(false);
		}
		this.pending.clear();
		this.titles.clear();
	}
}
