import { isAbsolute } from "node:path";
import type { KnowledgeAction, KnowledgeReadQuery } from "@drone/shared";
import { canonical } from "../project/project-roster";
import { type ExtensionReadHost, openExtensionReadHost } from "../session-engine/extension-read-host";
import { type BundledExtensionPackage, isReadonlyEntry } from "./bundled";
import { initKnowledgeSkeleton } from "./knowledge-skeleton";

/** pi-knowledge 1.x topics (README "Events"). */
const READ_TOPIC = "pi-knowledge:read";
const TIDY_TOPIC = "pi-knowledge:tidy";
const REVIEW_TOPIC = "pi-knowledge:review";
const CATEGORIES_TOPIC = "pi-knowledge:categories";
const CATEGORY_ACTION_MAP: Partial<Record<KnowledgeAction, string>> = {
	categoryCreate: "create",
	categoryRename: "rename",
	categoryMerge: "merge",
	categoryDelete: "delete",
	categoryPromote: "promote",
};
/** Tidy plans are always scoped to a project cwd by knowledge_tidy_plan; align reads/writes when cwd is omitted. */
const TIDY_READ_QUERIES = new Set<KnowledgeReadQuery>(["tidyPlans", "tidyFiles", "tidyHistory"]);

export interface KnowledgeReaderOptions {
	readonly agentDir: () => string;
	readonly bundled: () => readonly BundledExtensionPackage[];
	/** Test seam: replaces the hidden-session host. */
	readonly open?: typeof openExtensionReadHost;
}

function asRecord(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	return value as Record<string, unknown>;
}

function orderKnowledgeEntries(entries: readonly string[]): string[] {
	const readonlyEntries = entries.filter(isReadonlyEntry);
	const fullEntries = entries.filter((entry) => !isReadonlyEntry(entry));
	return [...readonlyEntries, ...fullEntries];
}

function extractVaultRoot(binding: unknown): string | null {
	if (!binding || typeof binding !== "object") return null;
	const rec = binding as Record<string, unknown>;
	for (const key of ["vault", "vaultRoot", "root", "dir"]) {
		const val = rec[key];
		if (typeof val === "string" && val.trim()) return val.trim();
	}
	return null;
}

/**
 * Pages without a chat session read and manage the Vault through pi-knowledge's topics and tools
 * (V2 知识与记忆). The hidden host loads pi-knowledge's read-only entry first and then the full
 * entry, once, on first use; `resetHost` disposes it so updated Vault settings take effect immediately.
 */
export class KnowledgeReader {
	private host: Promise<ExtensionReadHost> | undefined;

	constructor(private readonly options: KnowledgeReaderOptions) {}

	async query(query: KnowledgeReadQuery, input: unknown, cwd?: string): Promise<unknown> {
		if (cwd !== undefined && !isAbsolute(cwd))
			throw new Error("Knowledge reads need an absolute project path");
		const host = await this.start();
		const rawCwd = cwd ?? (TIDY_READ_QUERIES.has(query) ? this.options.agentDir() : undefined);
		const effectiveCwd = rawCwd ? canonical(rawCwd) : undefined;
		const answer = (await host.request(READ_TOPIC, {
			v: 1,
			query,
			input: input ?? {},
			...(effectiveCwd ? { cwd: effectiveCwd } : {}),
		})) as { v?: unknown; result?: unknown };
		if (answer?.v !== 1) throw new Error(`${READ_TOPIC}: unexpected answer`);
		return answer.result;
	}

	async act(action: KnowledgeAction, input: unknown, cwd?: string): Promise<unknown> {
		if (cwd !== undefined && !isAbsolute(cwd))
			throw new Error("Knowledge actions need an absolute project path");
		const normalizedCwd = cwd ? canonical(cwd) : undefined;
		if (action === "resetHost") {
			await this.dispose();
			return { reset: true };
		}
		if (action === "initSkeleton") {
			return this.runInitSkeleton(asRecord(input), normalizedCwd);
		}
		const host = await this.start();
		if (action === "healthCheck") {
			return host.callTool("knowledge_health_check", asRecord(input), normalizedCwd);
		}
		if (action === "createTidyPlan") {
			return host.callTool("knowledge_tidy_plan", asRecord(input), normalizedCwd);
		}
		const fallbackCwd = normalizedCwd ?? canonical(this.options.agentDir());
		if (action === "tidyApply" || action === "tidyMoves" || action === "tidyUndo") {
			const topicAction = action === "tidyApply" ? "apply" : action === "tidyMoves" ? "moves" : "undo";
			return this.requestTopic(host, TIDY_TOPIC, topicAction, input, fallbackCwd);
		}
		if (action === "modeBPlan" || action === "modeBApply" || action === "modeBUndo") {
			return this.requestTopic(host, TIDY_TOPIC, action, input, fallbackCwd);
		}
		const categoryAction = CATEGORY_ACTION_MAP[action];
		if (categoryAction) {
			return this.requestTopic(host, CATEGORIES_TOPIC, categoryAction, input, normalizedCwd);
		}
		const reviewAction = action === "reviewApply" ? "apply" : action === "reviewReject" ? "reject" : "undo";
		return this.requestTopic(host, REVIEW_TOPIC, reviewAction, input, normalizedCwd);
	}

	async dispose(): Promise<void> {
		const host = this.host;
		this.host = undefined;
		if (!host) return;
		const instance = await host.catch(() => undefined);
		if (instance) await instance.dispose();
	}

	private async requestTopic(
		host: ExtensionReadHost,
		topic: string,
		action: string,
		input: unknown,
		cwd?: string,
	): Promise<unknown> {
		const answer = (await host.request(topic, {
			v: 1,
			action,
			input: input ?? {},
			...(cwd ? { cwd } : {}),
		})) as { v?: unknown; result?: unknown };
		if (answer?.v !== 1) throw new Error(`${topic}: unexpected answer`);
		return answer.result;
	}

	private async runInitSkeleton(input: Record<string, unknown>, cwd?: string): Promise<unknown> {
		const dryRun = Boolean(input.dryRun);
		let vaultRoot = typeof input.vaultRoot === "string" ? input.vaultRoot.trim() : "";
		if (!vaultRoot) {
			const binding = await this.query("binding", {}, cwd);
			vaultRoot = extractVaultRoot(binding) ?? "";
		}
		if (!vaultRoot) throw new Error("No knowledge Vault path provided or bound");
		const result = await initKnowledgeSkeleton({ vaultRoot: canonical(vaultRoot), cwd, dryRun });
		if (!dryRun && result.createdCount > 0) {
			// Refresh the bound index when the active Vault matches the initialized folder.
			await this.query("overview", {}, cwd).catch(() => undefined);
		}
		return result;
	}

	private start(): Promise<ExtensionReadHost> {
		if (this.host) return this.host;
		const pkg = this.options.bundled().find((item) => item.key === "pi-knowledge");
		const entries = pkg ? orderKnowledgeEntries(pkg.entries) : [];
		if (!entries.length) return Promise.reject(new Error("pi-knowledge is not installed"));
		const agentDir = canonical(this.options.agentDir());
		const host = (this.options.open ?? openExtensionReadHost)({
			agentDir,
			cwd: agentDir,
			extensionPaths: entries,
		});
		this.host = host;
		host.catch(() => {
			if (this.host === host) this.host = undefined;
		});
		return host;
	}
}
