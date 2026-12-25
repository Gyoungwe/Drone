import { appendFile, chmod, lstat, mkdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { redactSecrets } from "@gyoungwe/drone-contracts";
import { createLogger } from "../log";
import { resolveGlobalMemoryDir } from "../services/memory-global-dir";
import { droneDir } from "../storage/drone-dir";
import type { MemoryChange } from "./harness";
import type { PiCoreLocation, PiCoreSource } from "./pi-core-library";

const log = createLogger("memory-receipts");
const MAX_RECEIPT_TITLE_LEN = 160;
const MAX_RECEIPTS_FILE_BYTES = 8 * 1024 * 1024;
const UNSAFE_CONTROL_RE =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: strip C0/DEL/C1 and invisible format/BiDi chars
	/[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/gu;
const receiptWriteQueues = new Map<string, Promise<unknown>>();

export type MemoryReceiptSource = "proposal" | "memory_save";

export interface MemoryReceiptEntry {
	readonly v: 1;
	readonly at: string;
	readonly sessionId?: string;
	readonly action: string;
	readonly layer: "project" | "global";
	readonly file: string;
	readonly revisionId?: number | string;
	readonly hash?: string | null;
	readonly projectCwd?: string;
	readonly title?: string;
	readonly source?: MemoryReceiptSource;
	readonly proposalTraceId?: string;
}

export interface ProposalAcceptedReceipt {
	readonly sessionId?: string;
	readonly projectCwd?: string;
	readonly title: string;
	readonly layer: "project" | "global";
	readonly file: string;
	readonly revisionId?: number | string;
	readonly proposalTraceId: string;
	readonly hash?: string | null;
	readonly at?: string;
}

export function memoryReceiptsPath(agentDir: string): string {
	return join(droneDir(agentDir), "drone-memory-receipts.jsonl");
}

function normalizeAbsolutePath(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed && !trimmed.includes("\0") && isAbsolute(trimmed) ? trimmed : undefined;
}

function cleanSingleLineField(raw: unknown, maxLen = 256): string | undefined {
	if (typeof raw !== "string") return undefined;
	const cleaned = raw.replaceAll(UNSAFE_CONTROL_RE, "").replaceAll(/\s+/g, " ").trim();
	return cleaned ? cleaned.slice(0, maxLen) : undefined;
}

export function sanitizeReceiptTitle(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const collapsed = raw.replaceAll(UNSAFE_CONTROL_RE, "").replaceAll(/\s+/g, " ").trim();
	if (!collapsed) return undefined;
	return redactSecrets(collapsed).slice(0, MAX_RECEIPT_TITLE_LEN).trim() || undefined;
}

async function assertSafeReceiptPath(file: string): Promise<void> {
	const dir = dirname(file);
	const dirInfo = await lstat(dir).catch((e: NodeJS.ErrnoException) =>
		e.code === "ENOENT" ? null : Promise.reject(e),
	);
	if (dirInfo && (dirInfo.isSymbolicLink() || !dirInfo.isDirectory())) {
		throw new Error("Memory receipts directory must be a non-symlink directory");
	}
	const fileInfo = await lstat(file).catch((e: NodeJS.ErrnoException) =>
		e.code === "ENOENT" ? null : Promise.reject(e),
	);
	if (fileInfo && (fileInfo.isSymbolicLink() || !fileInfo.isFile())) {
		throw new Error("Memory receipts ledger must be a regular non-symlink file");
	}
}

async function appendReceiptLine(file: string, entry: MemoryReceiptEntry): Promise<void> {
	const prev = receiptWriteQueues.get(file) ?? Promise.resolve();
	const next = prev.then(async () => {
		const line = JSON.stringify(entry);
		await assertSafeReceiptPath(file);
		await mkdir(dirname(file), { recursive: true, mode: 0o700 });
		await assertSafeReceiptPath(file);
		await appendFile(file, `${line}\n`, { mode: 0o600 });
		if (process.platform !== "win32") await chmod(file, 0o600);
		// Concurrent receipts may append after this one, so look for the whole line, not the last one.
		if (!(await readFile(file, "utf8")).split("\n").includes(line))
			throw new Error("Memory receipt ledger read-back mismatch");
	});
	const tracked = next
		.catch(() => undefined)
		.finally(() => {
			if (receiptWriteQueues.get(file) === tracked) receiptWriteQueues.delete(file);
		});
	receiptWriteQueues.set(file, tracked);
	return next;
}

export async function appendProposalReceipt(file: string, input: ProposalAcceptedReceipt): Promise<void> {
	const sessionId = cleanSingleLineField(input.sessionId);
	const projectCwd = normalizeAbsolutePath(input.projectCwd);
	const title = sanitizeReceiptTitle(input.title);
	const cleanFile = cleanSingleLineField(input.file) ?? input.file;
	const cleanTraceId = cleanSingleLineField(input.proposalTraceId) ?? input.proposalTraceId;
	await appendReceiptLine(file, {
		v: 1,
		at: input.at ?? new Date().toISOString(),
		...(sessionId ? { sessionId } : {}),
		action: "accept_proposal",
		layer: input.layer,
		file: cleanFile,
		...(input.revisionId !== undefined ? { revisionId: input.revisionId } : {}),
		...(input.hash !== undefined ? { hash: input.hash } : {}),
		...(projectCwd ? { projectCwd } : {}),
		...(title ? { title } : {}),
		source: "proposal",
		proposalTraceId: cleanTraceId,
	});
}

function parseReceiptLine(raw: string): MemoryReceiptEntry | null {
	if (!raw.trim()) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object") return null;
	const obj = parsed as Record<string, unknown>;
	const layer = obj.layer === "global" ? "global" : obj.layer === "project" ? "project" : null;
	const at = cleanSingleLineField(obj.at, 64) ?? "";
	const action = cleanSingleLineField(obj.action, 64) ?? "";
	const file = cleanSingleLineField(obj.file, 256) ?? "";
	if (!layer || !at || !action || !file) return null;
	const sessionId = cleanSingleLineField(obj.sessionId, 128);
	const projectCwd = normalizeAbsolutePath(obj.projectCwd);
	const title = sanitizeReceiptTitle(obj.title);
	const source: MemoryReceiptSource | undefined =
		obj.source === "proposal" || obj.source === "memory_save" ? obj.source : undefined;
	const proposalTraceId = cleanSingleLineField(obj.proposalTraceId, 128);
	const revisionId =
		typeof obj.revisionId === "number" || typeof obj.revisionId === "string" ? obj.revisionId : undefined;
	const hash = typeof obj.hash === "string" || obj.hash === null ? obj.hash : undefined;
	return {
		v: 1,
		at,
		...(sessionId ? { sessionId } : {}),
		action,
		layer,
		file,
		...(revisionId !== undefined ? { revisionId } : {}),
		...(hash !== undefined ? { hash } : {}),
		...(projectCwd ? { projectCwd } : {}),
		...(title ? { title } : {}),
		...(source ? { source } : {}),
		...(proposalTraceId ? { proposalTraceId } : {}),
	};
}

export async function readMemoryReceipts(file: string): Promise<MemoryReceiptEntry[]> {
	let content: string;
	try {
		await assertSafeReceiptPath(file);
		const info = await lstat(file);
		if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_RECEIPTS_FILE_BYTES) return [];
		content = await readFile(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
		throw error;
	}
	const entries: MemoryReceiptEntry[] = [];
	for (const line of content.split("\n")) {
		const parsed = parseReceiptLine(line);
		if (parsed) entries.push(parsed);
	}
	return entries;
}

/**
 * Host ledger of pi-core memory changes. A `memory_save` tool result is only a claim: it is
 * recorded once pi-core's own `.history.jsonl` (read through its library) holds the same revision
 * and hash, then read back. The entry text never enters the ledger.
 */
export class MemoryReceiptLedger {
	constructor(
		private readonly file: string,
		private readonly piCore: PiCoreSource,
		private readonly agentDir?: () => string,
	) {}

	async record(sessionId: string, cwd: string, change: MemoryChange): Promise<boolean> {
		const layer = change.layer === "global" ? "global" : "project";
		const location: PiCoreLocation =
			layer === "global"
				? { layer, globalDir: resolveGlobalMemoryDir({ agentDir: this.agentDir?.() }) }
				: { layer, projectPath: cwd };
		const { revisions } = (await this.piCore.lib()).memoryHistory(location, change.file);
		const match = revisions.some(
			(revision) => revision.id === change.revisionId && revision.afterHash === change.hash,
		);
		if (!match) {
			log.warn("memory change not found in pi-core history", { sessionId, file: change.file });
			return false;
		}
		const projectCwd = normalizeAbsolutePath(change.projectPath ?? cwd);
		await appendReceiptLine(this.file, {
			v: 1,
			at: new Date().toISOString(),
			sessionId,
			action: change.action,
			layer,
			file: change.file,
			revisionId: change.revisionId,
			hash: change.hash,
			...(projectCwd ? { projectCwd } : {}),
			source: "memory_save",
		});
		return true;
	}
}
