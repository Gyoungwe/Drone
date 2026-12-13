import { randomUUID } from "node:crypto";
import { join, posix } from "node:path";
import type { HostProfile } from "@drone/compute";
import { redactDiagnosticText } from "../diagnostics";
import { JsonStore } from "../json-store";
import { type DirectReply, runRemote } from "./direct-remote";

type Draft = {
	id: string;
	host: HostProfile;
	root: string;
	cwd: string;
	command: string;
	resources: string;
	result: string;
};
type RecordEntry = Omit<Draft, "command"> & {
	started: number;
	state: DirectReply["state"];
	exitCode?: number;
};
function summary(entry: RecordEntry) {
	return {
		id: entry.id,
		hostId: entry.host.alias,
		name: entry.result || entry.cwd,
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
function outside(relative: string) {
	return relative === ".." || relative.startsWith("../") || posix.isAbsolute(relative);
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
	}
	prepare(host: HostProfile, input: Record<string, unknown>) {
		const root = field(input.root),
			cwd = field(input.cwd),
			command = field(input.command),
			result = field(input.result);
		if (
			!command.trim() ||
			!posix.isAbsolute(root) ||
			!posix.isAbsolute(cwd) ||
			outside(posix.relative(root, cwd)) ||
			outside(posix.normalize(result))
		)
			throw Error("Invalid job path or command");
		const id = "direct-" + randomUUID();
		const draft = { id, host: { ...host }, root, cwd, command, result, resources: field(input.resources) };
		this.drafts.set(id, draft);
		return { id, host: host.host, root, cwd, command, result, resources: draft.resources };
	}
	discard(id: string) {
		this.drafts.delete(id);
	}
	async approve(id: string) {
		const draft = this.drafts.get(id);
		if (!draft) throw Error("Approval expired");
		this.discard(id);
		const { command, ...details } = draft;
		const entry: RecordEntry = { ...details, state: "running", started: Date.now() };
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
	async action(id: string, op: "status" | "log" | "cancel" | "result") {
		const entry = await this.get(id);
		if (op === "cancel" && entry.state !== "running") throw Error("Job already finished");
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
				}
			});
			if (transitioned) this.emit(summary(await this.get(id)));
		}
		const text = typeof reply.text === "string" ? reply.text : "";
		return {
			job: summary(await this.get(id)),
			text: op === "log" ? redactDiagnosticText(text.slice(-8192)) : text,
		};
	}
	private watch(entry: RecordEntry) {
		if (this.closed || entry.state !== "running" || this.watching.has(entry.id)) return;
		const timer = setTimeout(async () => {
			try {
				const { job } = await this.action(entry.id, "status");
				entry.state = job.state;
			} catch {
				this.onUpdate?.({ ...summary(entry), elapsed: "?" });
			} finally {
				this.watching.delete(entry.id);
				this.watch(entry);
			}
		}, 3000);
		this.watching.set(entry.id, timer.unref());
	}
	close() {
		this.closed = true;
		for (const timer of this.watching.values()) clearTimeout(timer);
		this.watching.clear();
		this.drafts.clear();
	}
}
