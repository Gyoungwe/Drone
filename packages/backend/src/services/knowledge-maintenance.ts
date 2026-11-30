import type { KnowledgeMaintenanceRun, KnowledgeMaintenanceSettings } from "@drone/shared";
import { type ScheduleInterval, scheduleInterval } from "../dispatch/ticker";
import { JsonStore } from "../json-store";
import { createLogger } from "../log";

const log = createLogger("knowledge-maintenance");
const DAY_MS = 24 * 60 * 60 * 1000;
const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const CONTENT_DEBOUNCE_MS = 10 * 60 * 1000;

export interface KnowledgeMaintenanceItem {
	readonly id: string;
	readonly kind: "missing-topic" | "source-changed" | "orphan" | "unlinked";
	readonly path: string;
	readonly title?: string;
	readonly detail?: string;
}

export interface KnowledgeMaintenanceRunPorts {
	readonly readNote: (path: string) => Promise<{
		title?: string;
		markdown: string;
		sourceMarkdown?: string;
		exists?: boolean;
	}>;
	readonly complete: (prompt: string, model?: string | null) => Promise<string>;
	readonly model?: string | null;
	readonly setTopic: (path: string, topic: string) => Promise<void>;
	readonly proposeWiki: (item: KnowledgeMaintenanceItem, proposal: Record<string, unknown>) => Promise<void>;
	readonly validateWikiLinks?: (proposal: Record<string, unknown>) => Promise<void>;
	readonly budget?: { readonly modelCalls: number };
	readonly signal?: AbortSignal;
}

export interface KnowledgeMaintenanceRunResult {
	readonly startedAt: string;
	readonly processed: number;
	readonly modelCalls: number;
	readonly items: readonly { id: string; kind: string; status: string; reason?: string }[];
}

/** Domain implementation supplied by the installed knowledge package. */
export interface KnowledgeMaintenanceOperations {
	planMaintenance(
		status: unknown,
		graph: unknown,
		settings: KnowledgeMaintenanceSettings,
	): KnowledgeMaintenanceItem[];
	runMaintenance(
		items: readonly KnowledgeMaintenanceItem[],
		ports: KnowledgeMaintenanceRunPorts,
	): Promise<KnowledgeMaintenanceRunResult>;
}

interface StoredState {
	version: 1;
	settings: KnowledgeMaintenanceSettings;
	runs: KnowledgeMaintenanceRun[];
}

const defaults = (): StoredState => ({
	version: 1,
	settings: { enabled: false, maxItems: 5, dailyLimit: 20, model: null },
	runs: [],
});

export interface KnowledgeMaintenanceOptions {
	path: string;
	maintenance: KnowledgeMaintenanceOperations;
	readOverview: (cwd: string) => Promise<any>;
	readGraph?: (cwd: string, revision: number) => Promise<any>;
	readNote: (cwd: string, path: string, revision: number) => Promise<any>;
	complete: (prompt: string, model?: string | null) => Promise<string>;
	setTopic?: (cwd: string, path: string, topic: string, revision: number) => Promise<void>;
	proposeWiki?: (
		cwd: string,
		item: KnowledgeMaintenanceItem,
		proposal: Record<string, unknown>,
		revision: number,
	) => Promise<void>;
}

export class KnowledgeMaintenanceService {
	private readonly store: JsonStore<StoredState>;
	private cancelTimer: (() => void) | null = null;
	private contentTimer: ReturnType<typeof setTimeout> | null = null;
	private running: Promise<KnowledgeMaintenanceRun> | null = null;
	private readonly triggered = new Set<Promise<void>>();

	constructor(private readonly options: KnowledgeMaintenanceOptions) {
		this.store = new JsonStore<StoredState>({
			path: options.path,
			storageId: "agent-knowledge-maintenance",
			defaultValue: defaults,
		});
	}

	async getSettings(): Promise<KnowledgeMaintenanceSettings> {
		return (await this.store.read()).settings;
	}
	async saveSettings(settings: KnowledgeMaintenanceSettings): Promise<KnowledgeMaintenanceSettings> {
		if (settings.maxItems < 1 || settings.dailyLimit < 1)
			throw new Error("maintenance limits must be positive");
		await this.store.update((state) => {
			state.settings = {
				enabled: settings.enabled === true,
				maxItems: Math.min(50, settings.maxItems),
				dailyLimit: Math.min(100, settings.dailyLimit),
				model: settings.model?.trim() || null,
			};
		});
		return this.getSettings();
	}
	async getRuns(): Promise<KnowledgeMaintenanceRun[]> {
		return (await this.store.read()).runs;
	}
	/** 每小时检查一次，满 24 小时才运行（计时器由宿主分派服务持有）。 */
	start(cwd: string, schedule: ScheduleInterval = scheduleInterval): void {
		if (this.cancelTimer) return;
		const tick = () => this.track(this.runIfDue(cwd), "scheduled maintenance failed");
		this.cancelTimer = schedule({ intervalMs: CHECK_INTERVAL_MS, tick });
	}
	notifyContentChanged(cwd: string): void {
		if (this.contentTimer) clearTimeout(this.contentTimer);
		this.contentTimer = setTimeout(() => {
			this.contentTimer = null;
			this.track(this.runIfEnabled(cwd), "content-triggered maintenance failed");
		}, CONTENT_DEBOUNCE_MS);
		this.contentTimer.unref?.();
	}
	dispose(): void {
		this.cancelTimer?.();
		if (this.contentTimer) clearTimeout(this.contentTimer);
		this.cancelTimer = null;
		this.contentTimer = null;
	}
	/** Settles once every timer-triggered run started so far has finished; their failures are logged, not rethrown. */
	async whenIdle(): Promise<void> {
		await Promise.all(this.triggered);
	}
	private track(work: Promise<void>, failure: string): void {
		const settled: Promise<void> = work
			.catch((error: unknown) => log.warn(failure, error))
			.finally(() => this.triggered.delete(settled));
		this.triggered.add(settled);
	}
	private async runIfDue(cwd: string): Promise<void> {
		const state = await this.store.read();
		if (!state.settings.enabled) return;
		const latest = state.runs[0]?.startedAt ? Date.parse(state.runs[0].startedAt) : 0;
		if (Date.now() - latest < DAY_MS) return;
		await this.runIfEnabled(cwd);
	}
	private async runIfEnabled(cwd: string): Promise<void> {
		if (!(await this.getSettings()).enabled) return;
		await this.runNow(cwd);
	}
	async runNow(cwd: string): Promise<KnowledgeMaintenanceRun> {
		this.running ??= this.runOnce(cwd).finally(() => {
			this.running = null;
		});
		return this.running;
	}
	private async runOnce(cwd: string): Promise<KnowledgeMaintenanceRun> {
		const state = await this.store.read();
		const settings = state.settings;
		const overview = await this.options.readOverview(cwd);
		const revision = Number(overview?.binding?.revision || overview?.index?.revision || 1);
		const graph = this.options.readGraph ? await this.options.readGraph(cwd, revision) : overview?.graph;
		const items = this.options.maintenance.planMaintenance(null, graph, settings);
		const today = new Date().toISOString().slice(0, 10);
		const usedToday = state.runs
			.filter((run) => run.startedAt.slice(0, 10) === today)
			.reduce((total, run) => total + run.modelCalls, 0);
		const remainingBudget = Math.max(0, settings.dailyLimit - usedToday);
		const result = await this.options.maintenance.runMaintenance(items, {
			readNote: async (path) => {
				const note = await this.options.readNote(cwd, path, revision);
				return {
					title: note.title,
					markdown: note.text || note.excerpt || "",
					sourceMarkdown: note.text || note.excerpt || "",
					exists: !note.missing,
				};
			},
			complete: this.options.complete,
			setTopic: async (path, topic) => {
				if (!this.options.setTopic) throw new Error("topic host port unavailable");
				await this.options.setTopic(cwd, path, topic, revision);
			},
			proposeWiki: async (item, proposal) => {
				if (!this.options.proposeWiki) throw new Error("Wiki review host port unavailable");
				await this.options.proposeWiki(cwd, item, proposal, revision);
			},
			validateWikiLinks: async (proposal) => {
				const links =
					typeof proposal.markdown === "string"
						? [...proposal.markdown.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g)]
						: [];
				for (const link of links) {
					const target = String(link[1]).trim();
					if (!target) continue;
					const candidates = target.endsWith(".md") ? [target] : [`${target}.md`, `Wiki/${target}.md`];
					let found = false;
					for (const candidate of candidates) {
						const note = await this.options.readNote(cwd, candidate, revision);
						if (!note.missing) {
							found = true;
							break;
						}
					}
					if (!found) throw new Error("unknown-wiki-target");
				}
			},
			budget: { modelCalls: remainingBudget },
			model: settings.model,
		});
		const run: KnowledgeMaintenanceRun = {
			startedAt: result.startedAt,
			processed: result.processed,
			modelCalls: result.modelCalls,
			items: [...result.items],
		};
		await this.store.update((state) => {
			state.runs.unshift(run);
			state.runs = state.runs.slice(0, 30);
		});
		return run;
	}
}
