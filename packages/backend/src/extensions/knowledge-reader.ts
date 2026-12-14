import {
	closeSync,
	constants as fsConstants,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
	unlinkSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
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

const RESERVED_LEASE_RE = /Knowledge writer is already reserved:\s*(.+?\.lock)(?=\.\s|\s|$)/u;
const MAX_LEASE_BYTES = 64 * 1024;
const MAX_POSIX_PID = 0x7fff_ffff;
const MAX_STALE_LEASE_RETRIES = 4;

function parsePositivePid(raw: unknown): number | null {
	if (typeof raw === "number")
		return Number.isSafeInteger(raw) && raw > 0 && raw <= MAX_POSIX_PID ? raw : null;
	if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
		const n = Number(raw.trim());
		return Number.isSafeInteger(n) && n > 0 && n <= MAX_POSIX_PID ? n : null;
	}
	return null;
}

function extractLeasePid(raw: string): number | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	try {
		const parsed = JSON.parse(trimmed) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			const pid = parsePositivePid((parsed as { pid?: unknown }).pid);
			if (pid !== null) return pid;
		}
	} catch {
		// Fall through to plain-text PID parsing.
	}
	const lines = trimmed
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter(Boolean);
	// pi-knowledge native lock file format: "<uuid>\n<pid>\n"
	if (lines.length === 2) {
		const secondLinePid = parsePositivePid(lines[1]);
		if (secondLinePid !== null) return secondLinePid;
	}
	if (lines.length === 1) {
		const singlePid = parsePositivePid(lines[0]);
		if (singlePid !== null) return singlePid;
	}
	const match = /\bpid\b\s*[:=]\s*(\d+)/iu.exec(trimmed);
	return match?.[1] ? parsePositivePid(match[1]) : null;
}

function isProcessDead(pid: number): boolean {
	if (pid === process.pid || pid <= 0 || pid > MAX_POSIX_PID) return false;
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException)?.code === "ESRCH";
	}
}

function readLeaseNoFollow(safeLockPath: string): { content: string; dev: number; ino: number } | null {
	let fd: number | undefined;
	try {
		fd = openSync(
			safeLockPath,
			fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
		);
		const info = fstatSync(fd);
		if (!info.isFile() || info.size <= 0 || info.size > MAX_LEASE_BYTES) return null;
		const buf = Buffer.allocUnsafe(info.size);
		let offset = 0;
		while (offset < info.size) {
			const n = readSync(fd, buf, offset, info.size - offset, null);
			if (n <= 0) break;
			offset += n;
		}
		return { content: buf.subarray(0, offset).toString("utf8"), dev: info.dev, ino: info.ino };
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function resolveSafeLeasesDir(agentDir: string): string | null {
	const knowledgeDir = join(canonical(agentDir), "pi-knowledge");
	const expectedDir = join(knowledgeDir, "leases");
	const knowledgeInfo = lstatSync(knowledgeDir, { throwIfNoEntry: false });
	if (!knowledgeInfo || knowledgeInfo.isSymbolicLink() || !knowledgeInfo.isDirectory()) return null;
	const dirInfo = lstatSync(expectedDir, { throwIfNoEntry: false });
	if (!dirInfo || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return null;
	try {
		const realExpectedDir = realpathSync(expectedDir);
		return realExpectedDir === expectedDir ? realExpectedDir : null;
	} catch {
		return null;
	}
}

function isSafeLeaseLeaf(leaf: string): boolean {
	return leaf.endsWith(".lock") && leaf !== ".lock" && !leaf.includes("/") && !leaf.includes("\\");
}

function reclaimDeadLeaseFile(safeLockPath: string): "reclaimed" | "missing" | "kept" {
	const initialInfo = lstatSync(safeLockPath, { throwIfNoEntry: false });
	if (!initialInfo) return "missing";
	if (initialInfo.isSymbolicLink() || !initialInfo.isFile() || initialInfo.size > MAX_LEASE_BYTES)
		return "kept";
	try {
		const lease = readLeaseNoFollow(safeLockPath);
		if (!lease) return "kept";
		const pid = extractLeasePid(lease.content);
		if (pid === null || !isProcessDead(pid)) return "kept";
		const currentInfo = lstatSync(safeLockPath, { throwIfNoEntry: false });
		if (!currentInfo) return "missing";
		if (
			currentInfo.isSymbolicLink() ||
			!currentInfo.isFile() ||
			currentInfo.dev !== lease.dev ||
			currentInfo.ino !== lease.ino
		)
			return "kept";
		unlinkSync(safeLockPath);
		return "reclaimed";
	} catch (err) {
		return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? "missing" : "kept";
	}
}

/**
 * Startup sweep: safely removes stale `pi-knowledge/leases/*.lock` files whose owner PID is dead
 * (`ESRCH`). Never follows symlinks or touches live/unparseable/current-process lease files.
 */
export function reclaimDeadKnowledgeLeases(agentDir: string): number {
	const realExpectedDir = resolveSafeLeasesDir(agentDir);
	if (!realExpectedDir) return 0;
	let entries: string[];
	try {
		entries = readdirSync(realExpectedDir);
	} catch {
		return 0;
	}
	let reclaimedCount = 0;
	for (const leaf of entries) {
		if (!isSafeLeaseLeaf(leaf)) continue;
		if (reclaimDeadLeaseFile(join(realExpectedDir, leaf)) === "reclaimed") reclaimedCount += 1;
	}
	return reclaimedCount;
}

function tryReclaimStaleLease(error: unknown, agentDir: string, reclaimed: Set<string>): boolean {
	const message = error instanceof Error ? error.message : String(error ?? "");
	const lockPath = RESERVED_LEASE_RE.exec(message)?.[1]?.trim();
	if (!lockPath || lockPath.includes("\0") || !isAbsolute(lockPath)) return false;
	const leaf = basename(lockPath);
	if (!isSafeLeaseLeaf(leaf)) return false;
	const realExpectedDir = resolveSafeLeasesDir(agentDir);
	if (!realExpectedDir) return false;
	let realParentDir: string;
	try {
		realParentDir = realpathSync(dirname(lockPath));
	} catch {
		return false;
	}
	if (realParentDir !== realExpectedDir) return false;
	const safeLockPath = join(realExpectedDir, leaf);
	if (reclaimed.has(safeLockPath)) return false;
	if (reclaimDeadLeaseFile(safeLockPath) === "kept") return false;
	reclaimed.add(safeLockPath);
	return true;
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
		const rawCwd = cwd ?? (TIDY_READ_QUERIES.has(query) ? this.options.agentDir() : undefined);
		const effectiveCwd = rawCwd ? canonical(rawCwd) : undefined;
		return this.withStaleLeaseRecovery(async (host) => {
			const answer = (await host.request(READ_TOPIC, {
				v: 1,
				query,
				input: input ?? {},
				...(effectiveCwd ? { cwd: effectiveCwd } : {}),
			})) as { v?: unknown; result?: unknown };
			if (answer?.v !== 1) throw new Error(`${READ_TOPIC}: unexpected answer`);
			return answer.result;
		});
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
		return this.withStaleLeaseRecovery(async (host) => {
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
		});
	}

	private async withStaleLeaseRecovery<T>(run: (host: ExtensionReadHost) => Promise<T>): Promise<T> {
		const reclaimed = new Set<string>();
		for (let attempt = 0; ; attempt += 1) {
			const hostPromise = this.start();
			try {
				return await run(await hostPromise);
			} catch (error) {
				if (
					attempt >= MAX_STALE_LEASE_RETRIES ||
					!tryReclaimStaleLease(error, this.options.agentDir(), reclaimed)
				)
					throw error;
				if (this.host === hostPromise) await this.dispose();
			}
		}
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
