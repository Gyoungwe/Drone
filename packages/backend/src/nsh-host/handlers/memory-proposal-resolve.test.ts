import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { makeHarnessExtension, type PendingMemoryProposal } from "../../extensions/harness";
import { HostEventHub } from "../../extensions/host-events";
import type { PiCoreResolveMemoryProposalInput } from "../../extensions/pi-core-library";
import type { MemoryItem, MemoryProposal, NshHostContext, RpcHandler } from "../types";
import { createMemoryHandlers } from "./memory";

async function makeTempProject(): Promise<{ root: string; agentDir: string; projectDir: string }> {
	const root = await realpath(await mkdtemp(join(tmpdir(), "mem-prop-resolve-")));
	const agentDir = join(root, "agent");
	const projectDir = join(root, "project");
	await mkdir(agentDir, { recursive: true });
	await mkdir(projectDir, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	return { root, agentDir, projectDir };
}

function mountHarnessWithBranch(
	projectDir: string,
	branch: Array<{ type: string; customType: string; timestamp: string; data: unknown }>,
) {
	let readProposals: (() => PendingMemoryProposal[]) | undefined;
	const ext = makeHarnessExtension(
		{
			hostEvents: new HostEventHub(),
			watchProposals: (read) => {
				readProposals = read;
				return () => {
					readProposals = undefined;
				};
			},
		},
		"main",
	);
	const listeners = new Map<string, (event: unknown, ctx: unknown) => void>();
	const factory = typeof ext === "function" ? ext : ext.factory;
	factory({
		on: (name: string, fn: (event: unknown, ctx: unknown) => void) => listeners.set(name, fn),
		registerTool: () => undefined,
		appendEntry: (customType: string, data: unknown) => {
			branch.push({ type: "custom", customType, timestamp: new Date().toISOString(), data });
		},
		events: { on: () => () => undefined, emit: () => undefined },
	} as never);
	listeners.get("session_start")?.(
		{},
		{
			cwd: projectDir,
			isProjectTrusted: () => true,
			sessionManager: { getSessionId: () => "sess-1", getBranch: () => branch },
		},
	);
	return () => readProposals?.() ?? [];
}

function makePiCoreResolveContext(
	agentDir: string,
	projectDir: string,
	readProposals: () => PendingMemoryProposal[],
	capturedInputs: PiCoreResolveMemoryProposalInput[],
): NshHostContext {
	return {
		agentDir,
		defaultCwd: projectDir,
		workspaceRoots: new Set([projectDir]),
		emitEvent: () => undefined,
		backend: {
			decisionFeedback: {
				listPendingMemoryProposals: readProposals,
				resolveDecisionOutcome: vi.fn(async () => true),
			},
			memory: {
				entries: async () => ({ projectAvailable: true, project: [], global: [] }),
				resolveProposal: async (input: PiCoreResolveMemoryProposalInput) => {
					capturedInputs.push(input);
					input.appendResolution?.({
						v: 1,
						traceId: input.proposal.traceId,
						choice: input.choice,
						...(input.proposal.gateTraceId ? { gateTraceId: input.proposal.gateTraceId } : {}),
					});
					return {
						traceId: input.proposal.traceId,
						choice: input.choice,
						userAction: "accepted",
						outcomeEmitted: false,
						saved: {
							layer: input.choice === "global" ? "global" : "project",
							file: `${input.proposal.traceId}.md`,
							revisionId: 1,
						},
					};
				},
			} as unknown as NonNullable<NshHostContext["backend"]["memory"]>,
		},
	};
}

function makeIdempotencyFixture(agentDir: string, projectDir: string) {
	const created: Array<{ type?: string; title: string }> = [];
	let pendingList = [
		{
			traceId: "prop-dup-1",
			sessionId: "sess-dup",
			cwd: projectDir,
			worthMemory: true,
			worthVault: false,
			createdAt: 1,
			suggestedTitle: "Feedback rule",
			suggestedContent: "Always check FDR before plotting.",
			suggestedType: "feedback" as const,
			suggestedLayer: "project" as const,
			resolve: () => {
				pendingList = [];
			},
		},
	];
	let releaseWrite: (() => void) | undefined;
	const writeGate = new Promise<void>((resolve) => {
		releaseWrite = resolve;
	});
	const ctx: NshHostContext = {
		agentDir,
		defaultCwd: projectDir,
		workspaceRoots: new Set([projectDir]),
		emitEvent: () => undefined,
		backend: {
			decisionFeedback: {
				listPendingMemoryProposals: () => pendingList,
				resolveDecisionOutcome: vi.fn(async () => true),
			},
			memory: {
				entries: async () => ({
					projectAvailable: true,
					project: created.map((c, idx) => ({
						ref: { kind: "file" as const, layer: "project" as const, file: `m-${idx + 1}.md` },
						layer: "project" as const,
						kind: "file" as const,
						title: c.title,
						description: c.title,
						body: "Always check FDR before plotting.",
						type: c.type ?? "project",
						author: "user",
						authorKind: "user" as const,
						claim: "judgment" as const,
						legacy: false,
						reviewAs: "judgment" as const,
						externallyModified: false,
						userEdited: false,
						updatedAt: 100,
					})),
					global: [],
				}),
				create: async (_cwd: string, input: { type?: string; title: string }) => {
					await writeGate;
					created.push({ type: input.type, title: input.title });
					return {
						ref: { kind: "file" as const, layer: "project" as const, file: `m-${created.length}.md` },
					};
				},
				edit: async () => ({}),
				delete: async () => ({ removed: true }),
			} as unknown as NonNullable<NshHostContext["backend"]["memory"]>,
		},
	};
	return { ctx, created, releaseWrite: () => releaseWrite?.() };
}

function invoke(handlers: Record<string, RpcHandler>, name: string, ...args: unknown[]) {
	const fn = handlers[name];
	if (!fn) throw new Error(`Missing handler: ${name}`);
	return fn(...args);
}

it("passes suggestedType and suggestedLayer from harness branch entries to listProposals and resolveProposal", async () => {
	const { agentDir, projectDir } = await makeTempProject();
	const readProposals = mountHarnessWithBranch(projectDir, [
		{
			type: "custom",
			customType: "pi-core.memory-proposal.v1",
			timestamp: "2026-12-16T10:00:00.000Z",
			data: {
				v: 1,
				traceId: "prop-ref-1",
				gateTraceId: "gate-ref-1",
				suggestedTitle: "Reference genome path",
				suggestedContent: "GRCh38 index lives at /data/ref/grch38",
				suggestedType: "reference",
				suggestedLayer: "global",
			},
		},
		{
			type: "custom",
			customType: "pi-core.memory-proposal.v1",
			timestamp: "2026-12-16T10:01:00.000Z",
			data: {
				v: 1,
				traceId: "prop-legacy-1",
				suggestedTitle: "Legacy proposal",
				suggestedContent: "Old proposal without type or layer",
				suggestedType: "invalid-type",
				suggestedLayer: "invalid-layer",
			},
		},
	]);

	const pending = readProposals();
	expect(pending).toHaveLength(2);
	expect(pending[0]).toMatchObject({
		traceId: "prop-ref-1",
		suggestedType: "reference",
		suggestedLayer: "global",
	});
	expect(pending[1]?.suggestedType).toBeUndefined();
	expect(pending[1]?.suggestedLayer).toBeUndefined();

	const capturedInputs: PiCoreResolveMemoryProposalInput[] = [];
	const ctx = makePiCoreResolveContext(agentDir, projectDir, readProposals, capturedInputs);
	const handlers = createMemoryHandlers(ctx) as Record<string, RpcHandler>;

	const listed = (await invoke(handlers, "memory.listProposals")) as MemoryProposal[];
	expect(listed[0]).toMatchObject({
		id: "prop-ref-1",
		suggestedScope: "global",
		suggestedLayer: "global",
		suggestedType: "reference",
	});
	expect(listed[1]).toMatchObject({ id: "prop-legacy-1", suggestedScope: "project" });
	expect(listed[1]?.suggestedType).toBeUndefined();

	await invoke(handlers, "memory.resolveProposal", "prop-ref-1", "accept_global", {
		idempotencyKey: "req-1",
	});
	expect(capturedInputs).toHaveLength(1);
	expect(capturedInputs[0]?.proposal).toMatchObject({
		traceId: "prop-ref-1",
		suggestedType: "reference",
		suggestedLayer: "global",
	});
	expect(capturedInputs[0]?.idempotencyKey).toBe("req-1");
});

it("deduplicates concurrent double-clicks and repeated calls via proposalId and idempotencyKey", async () => {
	const { agentDir, projectDir } = await makeTempProject();
	const { ctx, created, releaseWrite } = makeIdempotencyFixture(agentDir, projectDir);
	const handlers = createMemoryHandlers(ctx) as Record<string, RpcHandler>;

	const firstCall = invoke(handlers, "memory.resolveProposal", "prop-dup-1", "accept_project", {
		projectCwd: projectDir,
		idempotencyKey: "click-1",
	}) as Promise<MemoryItem>;
	const secondConcurrentCall = invoke(handlers, "memory.resolveProposal", "prop-dup-1", "accept_project", {
		projectCwd: projectDir,
		idempotencyKey: "click-1",
	}) as Promise<MemoryItem>;

	releaseWrite();
	const [res1, res2] = await Promise.all([firstCall, secondConcurrentCall]);
	expect(res1.id).toBe("file:project:m-1.md");
	expect(res2).toEqual(res1);
	expect(created).toEqual([{ type: "feedback", title: "Feedback rule" }]);

	const thirdCall = (await invoke(handlers, "memory.resolveProposal", "prop-dup-1", "accept_project", {
		projectCwd: projectDir,
	})) as MemoryItem;
	expect(thirdCall).toEqual(res1);
	expect(created).toHaveLength(1);
});

function makeRetryAndIsolationContext(
	agentDir: string,
	projectDir: string,
	calls: Array<{ id: string; type?: string }>,
): NshHostContext {
	let shouldFail = true;
	const pending = [
		{
			traceId: "prop-retry",
			sessionId: "s1",
			cwd: projectDir,
			worthMemory: true,
			worthVault: false,
			createdAt: 1,
			suggestedTitle: "Retry proposal",
			suggestedContent: "Body A",
			suggestedType: "__proto__" as unknown as "project",
			suggestedLayer: "constructor" as unknown as "project",
		},
		{
			traceId: "prop-other",
			sessionId: "s1",
			cwd: projectDir,
			worthMemory: true,
			worthVault: false,
			createdAt: 2,
			suggestedTitle: "Second proposal",
			suggestedContent: "Body B",
			suggestedType: "user" as const,
		},
	];
	return {
		agentDir,
		defaultCwd: projectDir,
		workspaceRoots: new Set([projectDir]),
		emitEvent: () => undefined,
		backend: {
			decisionFeedback: {
				listPendingMemoryProposals: () => pending,
				resolveDecisionOutcome: vi.fn(async () => true),
			},
			memory: {
				entries: async () => ({ projectAvailable: true, project: [], global: [] }),
				resolveProposal: async (input: PiCoreResolveMemoryProposalInput) => {
					if (input.proposal.traceId === "prop-retry" && shouldFail) {
						shouldFail = false;
						throw new Error("transient disk error");
					}
					calls.push({ id: input.proposal.traceId, type: input.proposal.suggestedType });
					return {
						traceId: input.proposal.traceId,
						choice: input.choice,
						userAction: "accepted",
						outcomeEmitted: false,
						saved: { layer: "project", file: `${input.proposal.traceId}.md`, revisionId: 1 },
					};
				},
			} as unknown as NonNullable<NshHostContext["backend"]["memory"]>,
		},
	};
}

it("allows retry after failure, isolates idempotencyKey across proposals, and blocks prototype keys", async () => {
	const { agentDir, projectDir } = await makeTempProject();
	const calls: Array<{ id: string; type?: string }> = [];
	const handlers = createMemoryHandlers(makeRetryAndIsolationContext(agentDir, projectDir, calls)) as Record<
		string,
		RpcHandler
	>;

	await expect(
		invoke(handlers, "memory.resolveProposal", "prop-retry", "accept_project", {
			projectCwd: projectDir,
			suggestedType: "toString",
			idempotencyKey: "shared-key",
		}),
	).rejects.toThrow("transient disk error");

	const retried = (await invoke(handlers, "memory.resolveProposal", "prop-retry", "accept_project", {
		projectCwd: projectDir,
		suggestedType: "constructor",
		idempotencyKey: "shared-key",
	})) as MemoryItem;
	expect(retried.id).toBe("file:project:prop-retry.md");

	// Reusing the same idempotencyKey on a DIFFERENT proposal must NOT return prop-retry's cached item
	const other = (await invoke(handlers, "memory.resolveProposal", "prop-other", "accept_project", {
		projectCwd: projectDir,
		idempotencyKey: "shared-key",
	})) as MemoryItem;
	expect(other.id).toBe("file:project:prop-other.md");
	expect(calls).toEqual([
		{ id: "prop-retry", type: undefined },
		{ id: "prop-other", type: "user" },
	]);
});
