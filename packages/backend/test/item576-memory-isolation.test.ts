import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import {
	ASK_USER_ANSWERED_TOPIC,
	buildAskUserMemoryProposal,
	buildProposalResolutionKey,
	markAskUserAnsweredEvent,
} from "../src/extensions/ask-user-memory-proposal";
import { makeHarnessExtension, type PendingMemoryProposal } from "../src/extensions/harness";
import { HarnessHost } from "../src/extensions/harness-host";
import { MemoryReceiptLedger, memoryReceiptsPath } from "../src/extensions/memory-receipts";
import type { PiCoreLibrary } from "../src/extensions/pi-core-library";
import { createMemoryHandlers } from "../src/nsh-host/handlers/memory";
import type { MemoryProposal, NshHostContext, RecentAcceptedMemory, RpcHandler } from "../src/nsh-host/types";
import { createProjectRoster } from "../src/project/project-roster";

type BranchEntry = { type: string; customType: string; timestamp: string; data: unknown };
type FakeEntry = {
	ref: { kind: "file"; layer: "project" | "global"; file: string };
	layer: "project" | "global";
	title: string;
	body: string;
	updatedAt: number;
};

async function makeFixture() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "i576-mem-iso-")));
	const [agentDir, projectA, projectB, projectALink] = ["agent", "project-a", "project-b", "a-link"].map(
		(n) => join(root, n),
	) as [string, string, string, string];
	await Promise.all([agentDir, projectA, projectB].map((d) => mkdir(d, { recursive: true })));
	await symlink(projectA, projectALink, process.platform === "win32" ? "junction" : "dir");
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	await createProjectRoster({ agentDir, listSessionCwds: async () => [] }).add(projectB);

	const projectStore = new Map<string, Map<string, FakeEntry>>();
	const globalStore = new Map<string, FakeEntry>();
	let seq = 0;
	const mapFor = (cwd: string) => {
		let m = projectStore.get(cwd);
		if (!m) {
			m = new Map();
			projectStore.set(cwd, m);
		}
		return m;
	};
	const memoryPort = {
		entries: async (cwd: string) => ({
			project: [...mapFor(cwd).values()],
			global: [...globalStore.values()],
		}),
		create: async (cwd: string, input: { layer: "project" | "global"; title: string; body: string }) => {
			seq += 1;
			const ref = { kind: "file" as const, layer: input.layer, file: `mem-${seq}.md` };
			const entry = { ref, layer: input.layer, title: input.title, body: input.body, updatedAt: Date.now() };
			(input.layer === "global" ? globalStore : mapFor(cwd)).set(ref.file, entry);
			return { ref };
		},
		edit: async () => ({}),
		delete: async () => ({ removed: true }),
	};
	return { agentDir, projectA, projectB, projectALink, memoryPort };
}

function mountSession(host: HarnessHost, sessionId: string, cwd: string, branch: BranchEntry[]) {
	const map = new Map<string, Set<(d: unknown) => void>>();
	const events = {
		on: (t: string, fn: (d: unknown) => void) => {
			const s = map.get(t) ?? new Set();
			s.add(fn);
			map.set(t, s);
			return () => s.delete(fn);
		},
		emit: (t: string, d: unknown) => {
			for (const fn of map.get(t) ?? []) fn(d);
		},
	};
	const lc = new Map<string, (e: unknown, c: unknown) => void>();
	const ext = makeHarnessExtension(host.deps(), "main");
	(typeof ext === "function" ? ext : ext.factory)({
		events,
		registerTool: () => undefined,
		appendEntry: (customType: string, data: unknown) =>
			branch.push({ type: "custom", customType, timestamp: new Date().toISOString(), data }),
		on: (n: string, fn: (e: unknown, c: unknown) => void) => lc.set(n, fn),
	} as never);
	const sessionManager = { getSessionId: () => sessionId, getBranch: () => branch };
	lc.get("session_start")?.({}, { cwd, isProjectTrusted: () => true, sessionManager });
	return events;
}

const makeHostCtx = (
	agentDir: string,
	defaultCwd: string,
	memoryPort: unknown,
	listPending: NonNullable<NshHostContext["backend"]["decisionFeedback"]>["listPendingMemoryProposals"],
): NshHostContext => ({
	agentDir,
	defaultCwd,
	workspaceRoots: new Set([defaultCwd]),
	emitEvent: () => undefined,
	backend: {
		memory: memoryPort as NonNullable<NshHostContext["backend"]["memory"]>,
		decisionFeedback: {
			listPendingMemoryProposals: listPending,
			resolveDecisionOutcome: vi.fn(async () => true),
		},
	},
});

const call = (h: Record<string, RpcHandler>, name: string, ...args: unknown[]) => {
	const fn = h[name];
	if (!fn) throw new Error(`Missing handler: ${name}`);
	return fn(...args);
};
const mkPending = (
	o: Partial<PendingMemoryProposal> & { traceId: string; cwd: string },
): PendingMemoryProposal => ({
	sessionId: o.sourceSessionId ?? "",
	worthMemory: true,
	worthVault: false,
	createdAt: 1,
	suggestedTitle: o.traceId,
	suggestedContent: "Body",
	...o,
});
const mkEntry = (timestamp: string, data: Record<string, unknown>): BranchEntry => ({
	type: "custom",
	customType: "pi-core.memory-proposal.v1",
	timestamp,
	data: { v: 1, ...data },
});

it("isolates A/B sessions, blocks empty/malformed filters, and resists 50-item cap", async () => {
	const { agentDir, projectA, projectB, projectALink, memoryPort } = await makeFixture();
	const host = new HarnessHost({ roots: () => [], agentDir: () => agentDir, keyProtector: () => undefined });
	const branchA = [
		mkEntry("2026-12-20T01:00:00.000Z", {
			traceId: "tr-a-1",
			suggestedTitle: "Session A rule",
			suggestedContent: "Use salmon quant.",
			sourceSessionId: "sess-a",
			sourceProjectCwd: projectA,
		}),
		mkEntry("2026-12-20T03:00:00.000Z", {
			traceId: "tr-legacy-1",
			suggestedTitle: "Legacy unscoped",
			suggestedContent: "No session or project.",
		}),
	];
	const branchB = Array.from({ length: 55 }, (_, i) =>
		mkEntry(new Date(Date.parse("2026-12-20T02:00:00.000Z") + i * 1000).toISOString(), {
			traceId: `tr-b-${i}`,
			suggestedTitle: `Session B ${i}`,
			suggestedContent: `Rule ${i}`,
			sourceSessionId: "sess-b",
			sourceProjectCwd: projectB,
		}),
	);
	mountSession(host, "sess-a", projectA, branchA);
	mountSession(host, "sess-b", projectB, branchB);

	const h = createMemoryHandlers(
		makeHostCtx(agentDir, projectA, memoryPort, (f) => host.listPendingMemoryProposals(f)),
	) as Record<string, RpcHandler>;

	const listA = (await call(h, "memory.listProposals", { sessionId: "sess-a" })) as MemoryProposal[];
	expect(listA.map((p) => p.id)).toEqual(["tr-a-1"]);
	expect(listA[0]?.legacyUnscoped).toBeUndefined();
	const aLeg = { sessionId: "sess-a", includeLegacy: true };
	expect(((await call(h, "memory.listProposals", aLeg)) as MemoryProposal[]).map((p) => p.id)).toEqual([
		"tr-a-1",
	]);
	expect(await call(h, "memory.listProposals", { sessionId: "  " })).toEqual([]);
	expect(await call(h, "memory.listProposals", "sess-a")).toEqual([]);
	expect(await call(h, "memory.listProposals", { projectCwd: "relative/path" })).toEqual([]);
	const projA = (await call(h, "memory.listProposals", {
		projectCwd: `${projectALink}/`,
	})) as MemoryProposal[];
	expect(projA.map((p) => p.id)).toEqual(["tr-a-1"]);
	const listB = (await call(h, "memory.listProposals", { sessionId: "sess-b" })) as MemoryProposal[];
	expect(listB).toHaveLength(50);
	expect(listB.every((p) => p.sourceSessionId === "sess-b")).toBe(true);
	await call(h, "memory.resolveProposal", "tr-a-1", "dismiss", { expectedSessionId: "sess-a" });
	expect(branchA.find((e) => e.customType === "pi-core.memory-resolution.v1")?.data).toMatchObject({
		traceId: "tr-a-1",
		choice: "discard",
		resolutionKey: expect.stringMatching(/^rk_[0-9a-f]{24}$/),
		resolvedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
	});
});

it("exposes legacy unscoped only in global inbox without forging ownership", async () => {
	const { agentDir, projectA, memoryPort } = await makeFixture();
	const host = new HarnessHost({ roots: () => [], agentDir: () => agentDir, keyProtector: () => undefined });
	const branchA = [
		mkEntry("2026-12-20T03:00:00.000Z", {
			traceId: "tr-legacy-1",
			suggestedTitle: "Legacy unscoped",
			suggestedContent: "No session or project.",
		}),
	];
	mountSession(host, "sess-a", projectA, branchA);
	const h = createMemoryHandlers(
		makeHostCtx(agentDir, projectA, memoryPort, (f) => host.listPendingMemoryProposals(f)),
	) as Record<string, RpcHandler>;

	const legacy = ((await call(h, "memory.listProposals")) as MemoryProposal[]).find(
		(p) => p.id === "tr-legacy-1",
	);
	expect(legacy).toMatchObject({ legacyUnscoped: true });
	expect(legacy?.sourceSessionId).toBeUndefined();
	expect(legacy?.sourceProjectCwd).toBeUndefined();
	const noLegacy = (await call(h, "memory.listProposals", { includeLegacy: false })) as MemoryProposal[];
	expect(noLegacy).toEqual([]);
});

it("emits pi-core resolutionKey from ask-user proposals and deduplicates cross-entry", () => {
	const request = {
		toolCallId: "tc-1",
		title: "HPC host",
		questions: [
			{ id: "host", label: "SSH host", prompt: "Host?", options: [{ value: "hpc-a", label: "hpc-a" }] },
		],
	};
	const response = { kind: "answer" as const, answers: { host: { values: ["hpc-a"] } } };
	const entry = buildAskUserMemoryProposal({ sessionId: "sess-1", cwd: "/tmp/proj", request, response });
	const key = buildProposalResolutionKey({
		name: entry?.suggestedTitle ?? "",
		body: entry?.suggestedContent ?? "",
		type: entry?.suggestedType,
		layer: entry?.suggestedLayer,
	});
	expect(entry?.resolutionKey).toBe(key);

	const host = new HarnessHost({
		roots: () => [],
		agentDir: () => "/tmp/no-i576",
		keyProtector: () => undefined,
	});
	const branch = [
		mkEntry("2026-12-20T01:00:00.000Z", {
			traceId: "pi-core-existing",
			resolutionKey: key,
			suggestedTitle: entry?.suggestedTitle,
			suggestedContent: "different phrasing",
			sourceSessionId: "sess-1",
			sourceProjectCwd: "/tmp/proj",
		}),
	];
	const events = mountSession(host, "sess-1", "/tmp/proj", branch);
	events.emit(
		ASK_USER_ANSWERED_TOPIC,
		markAskUserAnsweredEvent({ v: 1, sessionId: "sess-1", request, response }),
	);
	expect(branch).toHaveLength(1);
});

it("blocks cross-session resolve and replay with SOURCE_SESSION_MISMATCH", async () => {
	const { agentDir, projectA, memoryPort } = await makeFixture();
	const pending = [
		mkPending({ traceId: "tr-owned", sourceSessionId: "sess-a", sourceProjectCwd: projectA, cwd: projectA }),
		mkPending({ traceId: "tr-legacy", cwd: projectA, legacyUnscoped: true }),
	];
	const h = createMemoryHandlers(makeHostCtx(agentDir, projectA, memoryPort, () => pending)) as Record<
		string,
		RpcHandler
	>;
	const optsB = { projectCwd: projectA, expectedSessionId: "sess-b" };
	await expect(call(h, "memory.resolveProposal", "tr-owned", "accept_project", optsB)).rejects.toMatchObject({
		code: "SOURCE_SESSION_MISMATCH",
	});
	await expect(
		call(h, "memory.resolveProposal", "tr-legacy", "dismiss", { expectedSessionId: "sess-a" }),
	).rejects.toMatchObject({ code: "SOURCE_SESSION_MISMATCH" });
	await call(h, "memory.resolveProposal", "tr-owned", "accept_project", {
		projectCwd: projectA,
		expectedSessionId: "sess-a",
	});
	await expect(call(h, "memory.resolveProposal", "tr-owned", "accept_project", optsB)).rejects.toMatchObject({
		code: "SOURCE_SESSION_MISMATCH",
	});
});

async function seedAcceptedReceipts(
	ctx: NshHostContext,
	agentDir: string,
	projectA: string,
	projectB: string,
	secret: string,
) {
	const first = createMemoryHandlers(ctx) as Record<string, RpcHandler>;
	await call(first, "memory.resolveProposal", "p-a-proj", "accept_project", { projectCwd: projectA });
	await call(first, "memory.resolveProposal", "p-a-global", "accept_global");
	await call(first, "memory.resolveProposal", "p-b-proj", "accept_project", { projectCwd: projectB });
	await call(first, "memory.resolveProposal", "p-dismiss", "dismiss");
	const file = memoryReceiptsPath(agentDir);
	const old = {
		v: 1,
		at: "2025-01-01T00:00:00.000Z",
		sessionId: "old",
		action: "save",
		layer: "global",
		file: "old.md",
		revisionId: 1,
		hash: "h0",
	};
	const del = {
		v: 1,
		at: "2026-12-21T00:00:00.000Z",
		sessionId: "sess-a",
		action: "delete",
		layer: "project",
		file: "del.md",
		projectCwd: projectA,
	};
	await appendFile(file, `${["{bad", JSON.stringify(old), JSON.stringify(del)].join("\n")}\n`);
	const lib = {
		memoryHistory: () => ({ revisions: [{ id: 7, afterHash: "h7" }] }),
	} as unknown as PiCoreLibrary;
	await new MemoryReceiptLedger(file, { lib: async () => lib }, () => agentDir).record("sess-a", projectA, {
		action: "save",
		layer: "project",
		file: "saved.md",
		revisionId: 7,
		hash: "h7",
		sessionId: "sess-a",
	});
	expect(await readFile(file, "utf8")).not.toContain(secret);
}

it("persists redacted receipts across restart and isolates by session and project", async () => {
	const { agentDir, projectA, projectB, projectALink, memoryPort } = await makeFixture();
	const secret = "sk-1234567890abcdefghijklmnop";
	const pending = [
		mkPending({
			traceId: "p-a-proj",
			sourceSessionId: "sess-a",
			sourceProjectCwd: projectA,
			cwd: projectA,
			suggestedTitle: `Use token ${secret}`,
		}),
		mkPending({
			traceId: "p-a-global",
			sourceSessionId: "sess-a",
			sourceProjectCwd: projectA,
			cwd: projectA,
			suggestedTitle: "Report p-values",
		}),
		mkPending({ traceId: "p-b-proj", sourceSessionId: "sess-b", sourceProjectCwd: projectB, cwd: projectB }),
		mkPending({ traceId: "p-dismiss", sourceSessionId: "sess-a", sourceProjectCwd: projectA, cwd: projectA }),
	];
	const ctx = makeHostCtx(agentDir, projectA, memoryPort, () => pending);
	await seedAcceptedReceipts(ctx, agentDir, projectA, projectB, secret);

	const r = createMemoryHandlers(ctx) as Record<string, RpcHandler>;
	expect(await call(r, "memory.listRecentAccepted")).toEqual([]);
	expect(await call(r, "memory.listRecentAccepted", { scope: "session" })).toEqual([]);
	expect(await call(r, "memory.listRecentAccepted", { scope: "project" })).toEqual([]);
	const sessA = (await call(r, "memory.listRecentAccepted", {
		sessionId: "sess-a",
	})) as RecentAcceptedMemory[];
	expect(sessA.map((x) => x.id)).toEqual(["project:saved.md:7", "proposal:p-a-global", "proposal:p-a-proj"]);
	expect(sessA[0]?.source).toBe("memory_save");
	expect(sessA[2]?.title).not.toContain(secret);
	const projA = (await call(r, "memory.listRecentAccepted", {
		scope: "project",
		projectCwd: `${projectALink}/`,
		limit: 2,
	})) as RecentAcceptedMemory[];
	expect(projA.map((x) => x.id)).toEqual(["project:saved.md:7", "proposal:p-a-global"]);
	const projAAll = (await call(r, "memory.listRecentAccepted", {
		scope: "project",
		projectCwd: `${projectALink}/`,
	})) as RecentAcceptedMemory[];
	expect(projAAll.map((x) => x.id)).toEqual([
		"project:saved.md:7",
		"proposal:p-a-global",
		"proposal:p-a-proj",
	]);
	const projB = (await call(r, "memory.listRecentAccepted", {
		scope: "project",
		projectCwd: projectB,
	})) as RecentAcceptedMemory[];
	expect(projB.map((x) => x.id)).toEqual(["proposal:p-b-proj"]);
});
