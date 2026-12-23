import { randomUUID } from "node:crypto";
import { join, posix } from "node:path";
import type { HostProfile } from "@drone/compute";
import { REDACTED, redactSecrets, stripUrlCredentialsAndQuery } from "@gyoungwe/drone-contracts";
import { redactDiagnosticText } from "../diagnostics";
import { JsonStore } from "../json-store";
import { areSameProjectPathsSync, normalizeLocalProjectDir } from "../project/project-path";
import { type DirectReply, runRemote } from "./direct-remote";

const DRAFT_TTL_MS = 15 * 60 * 1000;
const MAX_DRAFTS = 64;
const RESULT_TAIL_BYTES = 32_768;
const LOG_TAIL_BYTES = 8_192;
const MAX_DIRECT_COMMAND_CHARS = 131_072;

type Draft = {
	id: string;
	scope: string;
	createdAt: number;
	host: HostProfile;
	root: string;
	cwd: string;
	command: string;
	resources: string;
	result: string;
	sessionId?: string;
	projectDir?: string;
};
type RecordEntry = Omit<Draft, "scope" | "createdAt"> & {
	sessionId?: string;
	projectDir?: string;
	finished?: number;
	started: number;
	state: DirectReply["state"];
	exitCode?: number;
};
function summary(entry: RecordEntry) {
	return {
		id: entry.id,
		hostId: entry.host.alias,
		name: redactDirectOutput(entry.result || entry.cwd, 32768),
		sessionId: entry.sessionId,
		...(entry.projectDir ? { projectDir: entry.projectDir } : {}),
		started: entry.started,
		finished: entry.finished,
		cwd: redactDirectOutput(entry.cwd, 32768),
		command: entry.command && redactDirectOutput(entry.command, MAX_DIRECT_COMMAND_CHARS),
		state: entry.state,
		progress: entry.state === "running" ? 0 : 1,
		elapsed: entry.exitCode === undefined ? "…" : `exit ${entry.exitCode}`,
		hasResult: Boolean(entry.result),
		exitCode: entry.exitCode,
	};
}
function field(raw: unknown) {
	if (typeof raw !== "string" || raw.includes("\0") || raw.length > 8192) throw Error("Invalid job field");
	return raw;
}
function commandField(raw: unknown) {
	if (
		typeof raw !== "string" ||
		raw.includes("\0") ||
		Buffer.byteLength(raw, "utf8") > MAX_DIRECT_COMMAND_CHARS
	) {
		throw Error("Invalid job command");
	}
	return raw;
}
function lineField(raw: unknown) {
	const value = field(raw);
	if (/[\r\n]/u.test(value)) throw Error("Invalid job field");
	return value;
}
function hasParentSegment(path: string) {
	return path.split("/").includes("..");
}
function outside(relative: string) {
	return relative === ".." || relative.startsWith("../") || posix.isAbsolute(relative);
}
function utf8Tail(text: string, maxBytes: number) {
	const buf = Buffer.from(text, "utf8");
	return buf.byteLength > maxBytes ? buf.subarray(buf.byteLength - maxBytes).toString("utf8") : text;
}
export function redactDirectOutput(text: string, maxBytes: number) {
	const redacted = redactSecrets(
		stripUrlCredentialsAndQuery(text, "[URL omitted]"),
		undefined,
		(kind) => (kind === "privateKey" ? "[REDACTED PEM]" : REDACTED),
		{ highEntropy: false },
	);
	return utf8Tail(redacted, maxBytes);
}
export class DirectJobs {
	onUpdate?: (job: ReturnType<typeof summary>) => void;
	private emit(job: ReturnType<typeof summary>) {
		this.onUpdate?.(job);
		this.notify(job);
	}
	private readonly store: JsonStore<RecordEntry[]>;
	private readonly drafts = new Map<string, Draft>();
	private readonly watching = new Map<string, NodeJS.Timeout>();
	private closed = false;
	constructor(
		readonly agentDir: string,
		private readonly notify: (job: ReturnType<typeof summary>) => void,
		private readonly remote = runRemote,
	) {
		this.store = new JsonStore({
			path: join(agentDir, "drone", "compute", "direct.json"),
			storageId: "agent-compute-root",
			mode: 0o600,
			defaultValue: (): RecordEntry[] => [],
		});
		void this.restore();
	}
	async restore() {
		try {
			const entries = await this.store.readStrict();
			if (this.closed) return;
			for (const entry of entries) this.watch(entry);
		} catch {
			// Ignore teardown or unreadable store during startup recovery.
		}
	}
	private pruneDrafts(now: number) {
		for (const [id, draft] of this.drafts) {
			if (now - draft.createdAt > DRAFT_TTL_MS) this.drafts.delete(id);
		}
	}
	prepare(host: HostProfile, input: Record<string, unknown>, scope = "default") {
		const root = lineField(input.root),
			cwd = lineField(input.cwd),
			command = commandField(input.command),
			result = lineField(input.result),
			resources = lineField(input.resources);
		if (
			!command.trim() ||
			!posix.isAbsolute(root) ||
			!posix.isAbsolute(cwd) ||
			hasParentSegment(root) ||
			hasParentSegment(cwd) ||
			hasParentSegment(result) ||
			outside(posix.relative(root, cwd)) ||
			outside(posix.normalize(result))
		)
			throw Error("Invalid job path or command");
		const now = Date.now();
		this.pruneDrafts(now);
		if (this.drafts.size >= MAX_DRAFTS) throw Error("Too many pending approvals");
		const id = "direct-" + randomUUID();
		const sessionId =
			typeof input.sessionId === "string" && input.sessionId.trim()
				? lineField(input.sessionId).trim()
				: undefined;
		const rawProjectDir =
			input.projectDir !== undefined && input.projectDir !== null && input.projectDir !== ""
				? lineField(input.projectDir)
				: undefined;
		const projectDir = rawProjectDir ? normalizeLocalProjectDir(rawProjectDir) : undefined;
		if (rawProjectDir && (!projectDir || rawProjectDir.split(/[\\/]/).includes("..")))
			throw Error("Invalid job path or command");
		const copiedHost: HostProfile = {
			...host,
			...(host.jumpHosts ? { jumpHosts: [...host.jumpHosts] } : {}),
		};
		const draft: Draft = {
			id,
			scope,
			createdAt: now,
			host: copiedHost,
			root,
			cwd,
			command,
			result,
			resources,
			...(sessionId ? { sessionId } : {}),
			...(projectDir ? { projectDir } : {}),
		};
		this.drafts.set(id, draft);
		return {
			id,
			host: host.host,
			root,
			cwd,
			command,
			result,
			resources,
			...(sessionId ? { sessionId } : {}),
			...(projectDir ? { projectDir } : {}),
		};
	}
	getDraft(id: string, scope = "default") {
		const draft = this.drafts.get(id);
		if (!draft) return undefined;
		if (Date.now() - draft.createdAt > DRAFT_TTL_MS) {
			this.drafts.delete(id);
			return undefined;
		}
		if (draft.scope !== scope) return undefined;
		return {
			id: draft.id,
			...(draft.sessionId ? { sessionId: draft.sessionId } : {}),
			...(draft.projectDir ? { projectDir: draft.projectDir } : {}),
		};
	}
	discard(id: string, scope = "default") {
		const draft = this.drafts.get(id);
		if (draft && draft.scope === scope) this.drafts.delete(id);
	}
	async approve(id: string, scope = "default", sessionId?: string, projectDir?: string) {
		const draft = this.drafts.get(id);
		if (!draft) throw Error("Approval expired");
		if (Date.now() - draft.createdAt > DRAFT_TTL_MS) {
			this.drafts.delete(id);
			throw Error("Approval expired");
		}
		if (draft.scope !== scope) throw Error("Approval scope mismatch");
		const incomingProjectDir =
			projectDir !== undefined && projectDir !== "" ? normalizeLocalProjectDir(projectDir) : undefined;
		if (projectDir !== undefined && projectDir !== "" && !incomingProjectDir)
			throw Error("Invalid projectDir");
		if (
			draft.projectDir &&
			incomingProjectDir &&
			!areSameProjectPathsSync(draft.projectDir, incomingProjectDir)
		)
			throw Error("Approval project scope mismatch");
		this.drafts.delete(id);
		const {
			command,
			scope: _scope,
			createdAt: _createdAt,
			sessionId: draftSessionId,
			projectDir: draftProjectDir,
			...details
		} = draft;
		const resolvedSessionId = draftSessionId || sessionId?.trim() || undefined;
		const resolvedProjectDir = draftProjectDir ?? incomingProjectDir;
		const entry: RecordEntry = {
			...details,
			command: redactDirectOutput(command, MAX_DIRECT_COMMAND_CHARS),
			...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
			...(resolvedProjectDir ? { projectDir: resolvedProjectDir } : {}),
			state: "running",
			started: Date.now(),
		};
		const response = await this.remote(
			entry.host,
			"start",
			{ ...this.payload(entry), command },
			this.agentDir,
		);
		if (!("state" in response) || response.state !== "running") throw Error("Start failed");
		await this.store.update((rows) => {
			rows.push(entry);
		});
		const saved = await this.get(id);
		this.emit(summary(saved));
		this.watch(saved);
		return summary(saved);
	}
	private payload(entry: RecordEntry) {
		const { root, cwd, id, result } = entry;
		return { root, cwd, id, result };
	}
	private async get(id: string) {
		const entry = (await this.store.readStrict()).find((row) => row.id === id);
		if (!entry) throw Error("Unknown direct job");
		return entry;
	}
	async list() {
		const entries = await this.store.readStrict();
		for (const entry of entries) this.watch(entry);
		return entries.map(summary);
	}
	async deleteJob(id: string): Promise<{ deleted: boolean; activeState?: string }> {
		let outcome: { deleted: boolean; activeState?: string } = { deleted: false };
		await this.store.update((rows) => {
			const idx = rows.findIndex((row) => row.id === id);
			if (idx < 0) return;
			const state = rows[idx]?.state;
			if (state === "running" || (state as string) === "queued") {
				outcome = { deleted: false, activeState: state };
				return;
			}
			rows.splice(idx, 1);
			outcome = { deleted: true };
		});
		if (outcome.deleted) {
			const timer = this.watching.get(id);
			if (timer) {
				clearTimeout(timer);
				this.watching.delete(id);
			}
		}
		return outcome;
	}
	async clearFinished(): Promise<string[]> {
		const removed: string[] = [];
		await this.store.update((rows) => {
			for (let i = rows.length - 1; i >= 0; i -= 1) {
				const row = rows[i];
				if (!row) continue;
				if (row.state === "running" || (row.state as string) === "queued") continue;
				removed.push(row.id);
				rows.splice(i, 1);
			}
		});
		for (const id of removed) {
			const timer = this.watching.get(id);
			if (timer) {
				clearTimeout(timer);
				this.watching.delete(id);
			}
		}
		return removed.reverse();
	}
	async page(id: string, cursor?: string) {
		const entry = await this.get(id);
		if (cursor !== undefined && !/^\d{1,16}$/u.test(cursor)) throw Error("Invalid cursor");
		const reply = await this.remote(
			entry.host,
			"log",
			{ ...this.payload(entry), page: true, cursor },
			this.agentDir,
		);
		if (!("state" in reply)) throw Error("Host not trusted");
		return {
			text: redactDirectOutput(reply.text ?? "", 262144),
			cursor: reply.cursor,
		};
	}
	async action(id: string, op: "status" | "log" | "cancel" | "result") {
		const entry = await this.get(id);
		if (op === "cancel" && entry.state !== "running") throw Error("Job already finished");
		if (op === "result" && !entry.result) throw Error("No result file configured");
		const reply = await this.remote(entry.host, op, this.payload(entry), this.agentDir);
		if (!("state" in reply)) throw Error("Host not trusted");
		if (entry.state === "running" && ["succeeded", "cancelled", "failed"].includes(reply.state)) {
			let transitioned = false;
			await this.store.update((rows) => {
				const current = rows.find((row) => row.id === id);
				if (current?.state === "running") {
					transitioned = true;
					current.state = reply.state;
					current.exitCode = reply.exitCode;
					current.finished = Date.now();
				}
			});
			if (transitioned) this.emit(summary(await this.get(id)));
		} else if (op === "cancel" && entry.state === "running") {
			this.watch(entry, 400);
		}
		const text = typeof reply.text === "string" ? reply.text : "";
		return {
			job: summary(await this.get(id)),
			text:
				op === "log"
					? redactDirectOutput(redactDiagnosticText(utf8Tail(text, LOG_TAIL_BYTES)), LOG_TAIL_BYTES)
					: op === "result"
						? redactDirectOutput(text, RESULT_TAIL_BYTES)
						: "",
		};
	}
	private watch(entry: RecordEntry, delayMs = 3000) {
		if (this.closed || entry.state !== "running") return;
		const id = entry.id;
		if (this.watching.has(id)) {
			if (delayMs >= 3000) return;
			clearTimeout(this.watching.get(id));
			this.watching.delete(id);
		}
		const timer = setTimeout(async () => {
			let next: RecordEntry | undefined;
			try {
				const current = await this.get(id);
				if (current.state !== "running") return;
				const { job } = await this.action(id, "status");
				if (job.state === "running") next = await this.get(id);
			} catch {
				const current = await this.get(id).catch(() => undefined);
				if (!this.closed && current?.state === "running") {
					this.onUpdate?.({ ...summary(current), elapsed: "?" });
					next = current;
				}
			} finally {
				this.watching.delete(id);
				if (next) this.watch(next);
			}
		}, delayMs);
		this.watching.set(id, timer.unref());
	}
	close() {
		this.closed = true;
		for (const timer of this.watching.values()) clearTimeout(timer);
		this.watching.clear();
		this.drafts.clear();
	}
}
