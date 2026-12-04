import type {
	SubagentDispatchInput,
	SubagentDispatchReceipt,
	SubagentInfo,
	SubagentPanelRun,
	SubagentPanelSnapshot,
} from "@drone/shared";
import type { BotHostRuntime } from "../bots/host-runtime";

/**
 * Compatibility subagent boundary during B2–B4 backend cutover (T783a).
 * Panel dispatch is retired in favor of `@gyoungwe/pi-bots` (`/bot ask`, `subagent` tool);
 * `listAvailable` and `listRuns` read from `@gyoungwe/pi-bots/store` so existing desktop UI stays green
 * until T783b replaces the V2 UI surfaces.
 */
export interface SubagentServicePort {
	listAvailable(): Promise<SubagentInfo[]>;
	listSession(sessionId: string): Promise<SubagentPanelSnapshot>;
	dispatch(sessionId: string, input: SubagentDispatchInput): Promise<SubagentDispatchReceipt>;
	abort(runId: string): Promise<boolean>;
	listRuns(sessionId: string): Promise<SubagentPanelRun[]>;
}

export class SubagentService implements SubagentServicePort {
	constructor(
		private readonly bots?: BotHostRuntime,
		private readonly defaultCwd?: string,
	) {}

	async listAvailable(): Promise<SubagentInfo[]> {
		if (!this.bots) return [];
		try {
			const store = await this.bots.store();
			const bundled = this.bots.bundled();
			const roster = store.readBotRoster({
				cwd: this.defaultCwd,
				projectTrusted: false,
				agentDir: this.bots.agentDir(),
				...(bundled
					? {
							bundledDirs: [
								{
									dir: bundled.dir,
									protectedIds: ["main", "analysis", "knowledge", "literature", "review"],
								},
							],
						}
					: {}),
			});
			return roster
				.filter((bot) => bot.sourceKind !== "project")
				.map((bot) => ({
					name: bot.name,
					description: bot.description,
					source: bot.sourceKind === "bundled" ? "builtin" : "user",
				}));
		} catch {
			return [];
		}
	}

	async listSession(sessionId: string): Promise<SubagentPanelSnapshot> {
		const agents = await this.listAvailable();
		const cwd = this.defaultCwd ?? process.cwd();
		const agentDir = this.bots?.agentDir() ?? "";
		return {
			sessionId,
			cwd,
			agents: agents.map((a) => ({
				name: a.name,
				description: a.description,
				source: a.source,
				tools: [],
				disabled: false,
				mcpAccess: "none" as const,
				trusted: true,
			})),
			maxConcurrent: 3,
			projectTrusted: true,
			userAgentsDir: agentDir ? `${agentDir}/agents` : "",
			projectAgentsDir: `${cwd}/.pi/agents`,
			readOnly: false,
		};
	}

	async dispatch(_sessionId: string, _input: SubagentDispatchInput): Promise<SubagentDispatchReceipt> {
		throw new Error("subagent-panel-retired: use /bot ask <id> <prompt> or the subagent tool");
	}

	async abort(_runId: string): Promise<boolean> {
		return false;
	}

	async listRuns(sessionId: string): Promise<SubagentPanelRun[]> {
		if (!this.bots) return [];
		try {
			const store = await this.bots.store();
			const records = store.listRunRecords({ parentSessionId: sessionId }, this.bots.agentDir());
			return records.map((rec) => {
				const startedAt = Date.parse(rec.startedAt) || Date.now();
				return {
					runId: rec.runId,
					dispatchId: rec.rootRunId,
					parentSessionId: rec.parentSessionId ?? sessionId,
					agent: rec.to,
					task: rec.task,
					source: "user" as const,
					cwd: rec.cwd,
					requiredTools: [],
					status:
						rec.status === "completed"
							? "done"
							: rec.status === "failed"
								? "error"
								: rec.status === "aborted"
									? "aborted"
									: "running",
					createdAt: startedAt,
					startedAt,
					...(rec.finishedAt ? { finishedAt: Date.parse(rec.finishedAt) || Date.now() } : {}),
					...(rec.summary ? { content: rec.summary } : {}),
					childSessionId: rec.sessionId,
					attempt: rec.round,
					followUp: false,
					contextState: "none" as const,
					pendingApprovalIds: [],
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						cost: 0,
						totalTokens: { tokens: rec.tokenUsage },
					},
					artifactPaths: {},
					exitCode: rec.status === "completed" ? 0 : rec.status === "running" ? undefined : 1,
				};
			});
		} catch {
			return [];
		}
	}
}
