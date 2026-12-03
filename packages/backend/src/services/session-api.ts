import { unlink } from "node:fs/promises";
import { join } from "node:path";
import type {
	AskResponse,
	ContextBreakdown,
	ContextSegmentText,
	ContextUsageInfo,
	CreateSessionOptions,
	ImageInput,
	PermissionAnswer,
	PermissionRequest,
	PromptIds,
	PromptReceipt,
	SessionMessage,
	SessionMeta,
	SessionStats,
	TodoItem,
	TrustAnswer,
} from "@drone/shared";
import { HarnessHost, packagedExtensionRoots } from "../extensions/harness-host";
import { createLogger } from "../log";
import { walkProjectFiles } from "../project/files";
import { canonicalProjectId } from "../project-id";
import { TraceRecorder } from "../session/trace";
import { getAgentDir } from "../session-engine/sdk";
import { readProjectTrustState } from "./project-trust-remedy";
import type {
	AskHandler,
	EventHandler,
	LoginHandler,
	PermissionHandler,
	PermissionResolvedHandler,
	TrustHandler,
} from "./session-api-types";
import { SessionMessageService } from "./session-messages";
import { moveSessionToProject } from "./session-move";
import type { ZoteroService } from "./zotero";

const log = createLogger("backend");

/** Session API composed by SessionService; implementations live in focused services. */
import { SessionSettingsApi } from "./session-api-settings";

export class SessionServiceApi extends SessionSettingsApi {
	/** State behind the bundled pure Pi extensions' harness side (credentials, grants, host events). */
	readonly harness = new HarnessHost({
		roots: () => this.host.options.desktopIntegration?.extensionPackageRoots ?? packagedExtensionRoots(),
		agentDir: () => getAgentDir(),
		keyProtector: () => this.host.options.hostKeyProtector,
		onDecision: (sessionId, record) => {
			const cwd = this.host.registry.get(sessionId)?.cwd;
			this.host.decisions.publish({ ...record, ...(cwd ? { projectId: canonicalProjectId(cwd) } : {}) }, cwd);
		},
	});
	async init(): Promise<void> {
		// Runs left `running` by the previous process are marked interrupted (kept, not deleted).
		await this.host.bots.recoverInterruptedRuns();
		// Retired managed-plugin WebDAV / Zotero slots move into the keychain vault once; the old file stays for rollback.
		await this.harness.credentials
			.migrateLegacy(join(getAgentDir(), "plugin-credentials.json"))
			.catch((error) => log.warn("legacy credential migration failed", { error: String(error) }));
		await this.host.knowledge.connect();
		await this.host.getModelRuntime();
	}

	/** 项目文件列表（@ 补全数据源，相对路径、目录带尾 /，TTL 缓存） */
	async listProjectFiles(cwd?: string): Promise<string[]> {
		return walkProjectFiles(cwd || this.host.options.defaultCwd || process.cwd());
	}

	async createSession(options: CreateSessionOptions): Promise<SessionMeta> {
		return this.host.construction.createSession(options);
	}

	async openSession(filePath: string): Promise<SessionMeta> {
		return this.host.construction.openSession(filePath);
	}

	async listSessions(cwd?: string): Promise<SessionMeta[]> {
		return this.host.lifecycle.list(cwd);
	}

	/** 跨全部项目目录枚举会话（项目管理页用，含活跃会话） */
	async listAllSessions(): Promise<SessionMeta[]> {
		return this.host.lifecycle.listAll();
	}

	async closeSession(sessionId: string): Promise<void> {
		this.host.registry.revoke(sessionId);
		this.host.modelWait.cleanup(sessionId);
		await this.host.lifecycle.close(sessionId, {
			// 面板派发的子会话随父会话关闭一起中止（登记表清空，不再推送事件）
			beforeDispose: (id: string) => this.host.subagentPanel.disposeSession(id),
			afterEngineDispose: (id: string) => {
				this.host.approvals.remove(id);
				for (const askGate of this.host.askGates.get(id) ?? []) askGate.dispose();
				this.host.askGates.delete(id);
				this.host.sessionPermissions.remove(id);
				this.host.capabilityRuntimes.delete(id);
				this.host.streamGuard.cleanup(id);
				this.host.eventRates.delete(id);
			},
			afterDispose: async (id: string) => {
				this.host.runtime.knowledge.reviewer?.clearSession?.(id);
				await this.host.traces.stop(id);
				log.info("session closed", id);
			},
		});
	}

	/** 删除历史会话（pi 无删除 API，会话即磁盘 jsonl，直接删文件） */
	async deleteSession(sessionId: string, sessionFile?: string): Promise<void> {
		const entry = this.host.registry.get(sessionId);
		const sessionDir = entry?.session.sessionManager.getSessionDir();
		const file = sessionFile ?? entry?.session.sessionManager.getSessionFile();
		if (entry) await this.host.closeSession(sessionId);
		if (!file) throw new Error(`Session file not found: ${sessionId}`);
		await unlink(file);
		if (sessionDir) await TraceRecorder.removeAll(sessionDir, sessionId);
		log.info("session deleted", sessionId);
	}

	/** 把会话移到另一个项目（目录）：完整历史分叉过去后删除原会话，见 session-move.ts */
	async moveSessionToProject(
		sessionId: string,
		sessionFile: string,
		targetCwd: string,
	): Promise<{ sessionFile: string }> {
		return moveSessionToProject(
			{
				busy: (id) => {
					const entry = this.host.registry.get(id);
					return entry ? entry.session.isStreaming || entry.session.isCompacting : undefined;
				},
				isProjectTrusted: (dir) => readProjectTrustState(this.host, dir).trusted,
				sessionsRoot: join(getAgentDir(), "sessions"),
				forkToCwd: (file, cwd) => this.host.sessionEngine.forkToCwd(file, cwd),
				deleteSession: (id, file) => this.deleteSession(id, file),
				log,
			},
			{ sessionId, sessionFile, targetCwd },
		);
	}

	/** @deprecated 通过 BackendServices.knowledgeSession.startSetup 使用。 */
	async startKnowledgeSetup(input: { sessionId: string; path?: string }): Promise<void> {
		await this.host.knowledgeSession.startSetup(input);
	}

	getZoteroStatus(): ReturnType<ZoteroService["getStatus"]> {
		return this.host.zotero.getStatus();
	}
	/** @deprecated 通过 BackendServices.knowledgeSession.resumeCheck 使用。 */
	async resumeKnowledgeCheck(sessionId: string): Promise<void> {
		await this.host.knowledgeSession.resumeCheck(sessionId);
	}

	async prompt(
		sessionId: string,
		text: string,
		images?: ImageInput[],
		requestIdOrIds?: string | PromptIds,
	): Promise<PromptReceipt> {
		// P14 Optimistic：渲染端传客户端 id 时原样回执（不参与去重，去重仍只认 requestId）
		if (requestIdOrIds && typeof requestIdOrIds === "object") {
			const receipt = await this.host.control.prompt(sessionId, text, images?.length ? images : undefined);
			return { ...receipt, ...requestIdOrIds };
		}
		return this.host.control.prompt(sessionId, text, images, requestIdOrIds);
	}
	async command(sessionId: string, name: string, args?: string): Promise<PromptReceipt> {
		return this.host.control.command(sessionId, name, args);
	}
	async retry(sessionId: string, requestId: string, expectedUserTimestamp?: number): Promise<PromptReceipt> {
		return this.host.control.retry(sessionId, requestId, expectedUserTimestamp);
	}
	async abort(sessionId: string): Promise<void> {
		return this.host.control.abort(sessionId);
	}
	checkSessionWritable(sessionId: string): "ok" | "not_found" | "read_only" {
		return this.host.control.checkSessionWritable(sessionId);
	}
	async clearQueue(sessionId: string): Promise<{ steering: string[]; followUp: string[] }> {
		return this.host.control.clearQueue(sessionId);
	}
	async getFollowUpMessages(sessionId: string): Promise<string[]> {
		return this.host.control.getFollowUpMessages(sessionId);
	}
	async setModel(sessionId: string, provider: string, modelId: string): Promise<void> {
		return this.host.control.setModel(sessionId, provider, modelId);
	}
	async setSkillNamesEnabled(
		sessionId: string,
		names: string[],
		enabled: boolean,
	): Promise<{ disabled: string[] }> {
		return this.host.control.setSkillNamesEnabled(sessionId, names, enabled);
	}

	async setThinkingLevel(sessionId: string, level: string): Promise<void> {
		return this.host.control.setThinkingLevel(sessionId, level);
	}
	async compact(sessionId: string, customInstructions?: string): Promise<void> {
		return this.host.control.compact(sessionId, customInstructions);
	}
	async getStats(sessionId: string): Promise<SessionStats> {
		return this.host.control.getStats(sessionId);
	}
	getEventRates(): Map<string, { window60s: number[]; lastEventAt: number }> {
		return this.host.control.getEventRates();
	}
	listActiveSessionRuntime(): {
		sessionId: string;
		streaming: boolean;
		compacting: boolean;
	}[] {
		return this.host.control.listActiveSessionRuntime();
	}
	getPendingPermissionRequests(): PermissionRequest[] {
		return this.host.control.getPendingPermissionRequests();
	}
	async getContextUsage(sessionId: string): Promise<ContextUsageInfo | null> {
		return this.host.control.getContextUsage(sessionId);
	}
	getContextBreakdown(sessionId: string): Promise<ContextBreakdown> {
		return this.host.control.getContextBreakdown(sessionId);
	}
	getContextSegment(sessionId: string, segmentId: string): Promise<ContextSegmentText> {
		return this.host.control.getContextSegment(sessionId, segmentId);
	}

	async steerSubagent(
		sessionId: string,
		message: string,
		mode: "steer" | "followUp" = "steer",
	): Promise<void> {
		const control = this.host.liveSubagents.get(sessionId);
		if (!control) throw new Error("Subagent is no longer running");
		const text = message.trim();
		if (!text) throw new Error("Steer message cannot be empty");
		await control.steer(text, mode);
	}

	replySubagentSupervisor(sessionId: string, requestId: string, message: string): void {
		const control = this.host.liveSubagents.get(sessionId);
		if (!control) throw new Error("Subagent is no longer running");
		const text = message.trim();
		if (!text) throw new Error("Supervisor reply cannot be empty");
		if (!control.reply(requestId, text)) throw new Error("Supervisor request is no longer pending");
	}

	async setSessionName(sessionId: string, name: string): Promise<void> {
		const entry = this.host.requireSession(sessionId);
		if (entry.readOnly) throw new Error("Cannot rename a read-only subagent transcript");
		this.host.sessionEngine.setSessionName(entry.session, name);
	}

	/** 导出会话内容（HTML/JSONL）；返回文件内容，由调用方保存 */
	async exportSession(sessionId: string, format: "html" | "jsonl"): Promise<string> {
		return this.host.messageService.exportSession(sessionId, format);
	}

	async getSessionMessages(sessionId: string): Promise<SessionMessage[]> {
		return this.host.messageService.getSessionMessages(sessionId);
	}

	async peekSubagentMessages(filePath: string): Promise<SessionMessage[]> {
		return this.host.messageService.peekSubagentMessages(filePath);
	}

	async peekSessionMessages(sessionId: string): Promise<SessionMessage[] | null> {
		return this.host.messageService.peekSessionMessages(sessionId);
	}

	async getTodos(sessionId: string): Promise<TodoItem[]> {
		return this.host.messageService.getTodos(sessionId);
	}

	async forkSession(sessionId: string, ref: { entryId?: string; text?: string }): Promise<SessionMeta> {
		return this.host.messageService.forkSession(sessionId, ref);
	}

	static readonly RECALLED_MARKER_TYPE = SessionMessageService.RECALLED_MARKER_TYPE;

	async recallMessage(
		sessionId: string,
		ref: { entryId?: string; text?: string; timestamp?: number },
	): Promise<{ text: string; images: ImageInput[] }> {
		return this.host.messageService.recallMessage(sessionId, ref);
	}

	onEvent(handler: EventHandler): () => void {
		return this.host.getEventService().onEvent(handler);
	}

	onAskRequest(handler: AskHandler): () => void {
		this.host.askHandlers.add(handler);
		return () => this.host.askHandlers.delete(handler);
	}

	respondAsk(requestId: string, response: AskResponse, ownerId?: number): boolean {
		for (const gates of this.host.askGates.values()) {
			for (const gate of gates) {
				if (gate.respond(requestId, response, ownerId)) return true;
			}
		}
		return false;
	}

	/** @deprecated 通过 BackendServices.approvals.onRequest 使用。 */
	onPermissionRequest(handler: PermissionHandler): () => void {
		return this.host.approvals.onRequest(handler);
	}

	/** 权限请求被桌面端实际应答后通知被动观察者。 */
	/** @deprecated 通过 BackendServices.approvals.onResolved 使用。 */
	onPermissionResolved(handler: PermissionResolvedHandler): () => void {
		return this.host.approvals.onResolved(handler);
	}

	onTrustRequest(handler: TrustHandler): () => void {
		this.host.trustHandlers.add(handler);
		return () => this.host.trustHandlers.delete(handler);
	}

	onLoginEvent(handler: LoginHandler): () => void {
		this.host.loginHandlers.add(handler);
		return () => this.host.loginHandlers.delete(handler);
	}

	/** @deprecated 通过 BackendServices.approvals.respond 使用。 */
	respondPermission(requestId: string, answer: PermissionAnswer): void {
		this.host.approvals.respond(requestId, answer);
	}

	respondTrust(requestId: string, answer: TrustAnswer): void {
		this.host.projectTrust.respond(requestId, answer);
	}

	async dispose(): Promise<void> {
		this.host.modelWait.dispose();
		await this.host.registry.disposeAll((session) => this.host.sessionEngine.dispose(session));
		this.host.knowledge.dispose();
		await this.harness.knowledge.dispose();
		this.host.getEventService().clear();
		this.host.approvals.dispose();
		this.host.sessionPermissions.dispose();
		this.host.trustHandlers.clear();
		this.host.projectTrust.dispose();
		this.host.traces.disposeAll();
		await this.host.runtime.dispose();
		log.info("backend disposed");
	}
}
