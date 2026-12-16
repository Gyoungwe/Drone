import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type {
	PiCoreGroomApplyInput,
	PiCoreGroomPreviewResult,
	PiCoreLocation,
	PiCoreResolveMemoryProposalInput,
} from "../../extensions/pi-core-library";
import { createMemoryUserPort } from "../../services/memory-user-port";
import {
	type MemoryGroomApplyResult,
	type MemoryGroomPreviewResult,
	type MemoryItem,
	type MemoryProposal,
	type NshHostContext,
	NshHostError,
	type RpcHandler,
} from "../types";
import { createMemoryHandlers } from "./memory";
import { areSameProjectPaths, foldProjectPathForCompare } from "./memory-proposal-fields";

async function makeTwoProjects() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "mem-groom-")));
	const agentDir = join(root, "agent");
	const projA = join(root, "proj-a");
	const projB = join(root, "proj-b");
	await mkdir(agentDir, { recursive: true });
	await mkdir(projA, { recursive: true });
	await mkdir(projB, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	return { root, agentDir, projA, projB };
}

function makeCaller(handlers: Record<string, RpcHandler>) {
	return (name: string, ...args: unknown[]) => {
		const fn = handlers[name];
		if (!fn) throw new Error(`Missing handler: ${name}`);
		return fn(...args);
	};
}

function makeLockedProposalContext(
	agentDir: string,
	projA: string,
	projB: string,
	captured: PiCoreResolveMemoryProposalInput[],
): NshHostContext {
	const pending = [
		{
			traceId: "ask-lock-1",
			sessionId: "sess-a",
			sourceSessionId: "sess-a",
			cwd: projA,
			sourceProjectCwd: projA,
			worthMemory: true,
			worthVault: false,
			createdAt: 100,
			suggestedTitle: "HPC cluster reference",
			suggestedContent: "- SSH host: hpc-gpu-01",
			basis: "ask-user-confirmed" as const,
			userQuote: "SSH host: hpc-gpu-01",
			suggestedType: "reference" as const,
			suggestedLayer: "project" as const,
			host: "hpc-gpu-01",
			resolve: vi.fn(),
		},
	];
	const entry = {
		ref: { layer: "project", kind: "file", file: "hpc.md" },
		layer: "project",
		kind: "file",
		title: "HPC cluster reference",
		description: "HPC cluster reference",
		body: "- SSH host: hpc-gpu-01",
		type: "reference",
		host: "hpc-gpu-01",
		author: "user",
		authorKind: "user",
		claim: "judgment",
		legacy: false,
		reviewAs: "judgment",
		externallyModified: false,
		userEdited: true,
		editedByUser: true,
	};
	return {
		agentDir,
		defaultCwd: projB,
		workspaceRoots: new Set([projA, projB]),
		emitEvent: () => undefined,
		backend: {
			decisionFeedback: {
				listPendingMemoryProposals: () => pending,
				resolveDecisionOutcome: vi.fn(async () => true),
			},
			memory: {
				entries: async () => ({ projectAvailable: true, project: [entry], global: [] }),
				resolveProposal: async (input: PiCoreResolveMemoryProposalInput) => {
					captured.push(input);
					return {
						traceId: input.proposal.traceId,
						choice: input.choice,
						userAction: "accepted",
						outcomeEmitted: false,
						saved: { layer: "project", file: "hpc.md", revisionId: 7 },
					};
				},
			} as unknown as NonNullable<NshHostContext["backend"]["memory"]>,
		},
	};
}

function makeFakeGroomPreview(): PiCoreGroomPreviewResult {
	return {
		v: 1,
		layer: "project",
		suggestions: [
			{
				id: "groom-merge-1",
				action: "merge",
				title: "Merge duplicate QC thresholds",
				reason: "Two project notes specify identical liver mt% thresholds.",
				type: "project",
				host: null,
				affectedFiles: ["qc-1.md", "qc-2.md"],
				baselines: [
					{ file: "qc-1.md", hash: "h1" },
					{ file: "qc-2.md", hash: "h2" },
				],
				baselineHash: "sha256-valid-baseline",
				userProtected: false,
				before: "mt% < 15% (v1)\n---\nmt% < 15% (v2)",
				after: "mt% < 15% for liver samples",
				result: {
					file: "qc-1.md",
					name: "Liver QC threshold",
					description: "Merged liver mt% threshold",
					body: "mt% < 15% for liver samples",
				},
				removes: ["qc-2.md"],
				diff: [
					{ file: "qc-1.md", before: "mt% < 15% (v1)", after: "mt% < 15% for liver samples" },
					{ file: "qc-2.md", before: "mt% < 15% (v2)", after: null },
				],
			},
		],
	};
}

function makeGroomContext(
	agentDir: string,
	projA: string,
	applyCalls: Array<{ location: PiCoreLocation; input: PiCoreGroomApplyInput }>,
): NshHostContext {
	const fakePreview = makeFakeGroomPreview();
	return {
		agentDir,
		defaultCwd: projA,
		workspaceRoots: new Set([projA]),
		emitEvent: () => undefined,
		backend: {
			memory: {
				entries: async () => ({ projectAvailable: true, project: [], global: [] }),
				groomPreview: async (location: PiCoreLocation) =>
					location.layer === "project" ? fakePreview : { v: 1, layer: "global", suggestions: [] },
				groomApply: async (location: PiCoreLocation, input: PiCoreGroomApplyInput) => {
					applyCalls.push({ location, input });
					const errCode =
						input.baselineHash === "stale-hash"
							? "BASELINE_HASH_MISMATCH"
							: input.id === "groom-user-protected"
								? "USER_PROTECTED"
								: undefined;
					if (errCode) throw Object.assign(new Error(errCode), { code: errCode });
					return {
						v: 1,
						applied: true,
						id: input.id,
						action: "merge",
						affectedFiles: ["qc-1.md", "qc-2.md"],
						revisionIds: [11, 12],
						changes: [],
					};
				},
			} as unknown as NonNullable<NshHostContext["backend"]["memory"]>,
		},
	};
}

it("exposes proposal metadata and blocks writing to a different project than sourceProjectCwd", async () => {
	const { agentDir, projA, projB } = await makeTwoProjects();
	const captured: PiCoreResolveMemoryProposalInput[] = [];
	const call = makeCaller(createMemoryHandlers(makeLockedProposalContext(agentDir, projA, projB, captured)));

	const listed = (await call("memory.listProposals")) as MemoryProposal[];
	expect(listed).toHaveLength(1);
	expect(listed[0]).toMatchObject({
		id: "ask-lock-1",
		basis: "ask-user-confirmed",
		userQuote: "SSH host: hpc-gpu-01",
		sourceSessionId: "sess-a",
		sourceProjectCwd: projA,
		suggestedType: "reference",
		suggestedLayer: "project",
		host: "hpc-gpu-01",
	});

	await expect(
		call("memory.resolveProposal", "ask-lock-1", "accept_project", { projectCwd: projB }),
	).rejects.toMatchObject({ code: "SOURCE_PROJECT_MISMATCH" });
	expect(captured).toHaveLength(0);

	const saved = (await call("memory.resolveProposal", "ask-lock-1", "accept_project", {})) as MemoryItem;
	expect(captured).toHaveLength(1);
	expect(captured[0]?.projectPath).toBe(projA);
	expect(captured[0]?.proposal).toMatchObject({
		basis: "ask-user-confirmed",
		userQuote: "SSH host: hpc-gpu-01",
		sourceSessionId: "sess-a",
		sourceProjectCwd: projA,
		host: "hpc-gpu-01",
	});
	expect(saved).toMatchObject({
		type: "reference",
		host: "hpc-gpu-01",
		editedByUser: true,
		projectCwd: projA,
	});
});

it("degrades gracefully when bundled pi-core does not support grooming", async () => {
	const { agentDir, projA } = await makeTwoProjects();
	const ctx: NshHostContext = {
		agentDir,
		defaultCwd: projA,
		workspaceRoots: new Set([projA]),
		emitEvent: () => undefined,
		backend: {
			memory: {
				entries: async () => ({ projectAvailable: true, project: [], global: [] }),
				groomPreview: async () => null,
			} as unknown as NonNullable<NshHostContext["backend"]["memory"]>,
		},
	};
	const call = makeCaller(createMemoryHandlers(ctx));
	const preview = (await call("memory.groomPreview", { scope: "project" })) as MemoryGroomPreviewResult;
	expect(preview.supported).toBe(false);
	expect(preview.unsupportedReason).toBeTruthy();
	expect(preview.suggestions).toEqual([]);

	await expect(call("memory.groomApply", { proposalId: "g1", baselineHash: "abc" })).rejects.toMatchObject({
		code: "GROOM_UNSUPPORTED",
	});
});

it("returns groom previews and enforces baselineHash and edited:user protection on apply", async () => {
	const { agentDir, projA } = await makeTwoProjects();
	const applyCalls: Array<{ location: PiCoreLocation; input: PiCoreGroomApplyInput }> = [];
	const call = makeCaller(createMemoryHandlers(makeGroomContext(agentDir, projA, applyCalls)));

	const preview = (await call("memory.groomPreview", {
		scope: "project",
		projectCwd: projA,
	})) as MemoryGroomPreviewResult;
	expect(preview.supported).toBe(true);
	expect(preview.suggestions[0]).toMatchObject({
		id: "groom-merge-1",
		scope: "project",
		projectCwd: projA,
		action: "merge",
		affectedIds: ["file:project:qc-1.md", "file:project:qc-2.md"],
		baselineHash: "sha256-valid-baseline",
		userProtected: false,
	});
	for (const [id, hash, code] of [
		["groom-merge-1", "stale-hash", "BASELINE_HASH_MISMATCH"],
		["groom-user-protected", "sha256-valid-baseline", "USER_PROTECTED"],
	] as const) {
		await expect(
			call("memory.groomApply", { proposalId: id, baselineHash: hash, scope: "project", projectCwd: projA }),
		).rejects.toMatchObject({ code });
	}
	await expect(call("memory.groomApply", { proposalId: "groom-merge-1" })).rejects.toBeInstanceOf(
		NshHostError,
	);
	const applied = (await call("memory.groomApply", {
		proposalId: "groom-merge-1",
		baselineHash: "sha256-valid-baseline",
		scope: "project",
		projectCwd: projA,
	})) as MemoryGroomApplyResult;
	expect(applied).toEqual({
		applied: true,
		proposalId: "groom-merge-1",
		action: "merge",
		affectedIds: ["file:project:qc-1.md", "file:project:qc-2.md"],
		revisionIds: [11, 12],
	});
	expect(applyCalls).toHaveLength(3);
});

it("enforces cross-platform sourceProjectCwd matching and groom path containment", async () => {
	const { root, agentDir, projA, projB } = await makeTwoProjects();
	const outsider = join(root, "outsider");
	const linkA = join(root, "link-a");
	const linkOut = join(root, "link-out");
	await mkdir(outsider, { recursive: true });
	await symlink(projA, linkA);
	await symlink(outsider, linkOut);

	expect(await areSameProjectPaths(projA, `${projA}/`)).toBe(true);
	expect(await areSameProjectPaths(projA, linkA)).toBe(true);
	expect(foldProjectPathForCompare("C:\\Users\\Alice\\Proj\\", "win32")).toBe(
		foldProjectPathForCompare("c:/users/alice/proj", "win32"),
	);
	expect(foldProjectPathForCompare("/Tmp/Proj", "linux")).not.toBe(
		foldProjectPathForCompare("/tmp/proj", "linux"),
	);

	const captured: PiCoreResolveMemoryProposalInput[] = [];
	const lockCall = makeCaller(
		createMemoryHandlers(makeLockedProposalContext(agentDir, projA, projB, captured)),
	);
	await expect(
		lockCall("memory.resolveProposal", "ask-lock-1", "accept_project", { projectCwd: "" }),
	).rejects.toMatchObject({ code: "INVALID_PATH" });
	await lockCall("memory.resolveProposal", "ask-lock-1", "accept_project", { projectCwd: `${linkA}/` });
	expect(captured).toHaveLength(1);
	expect(captured[0]?.type).toBe("reference");

	const applyCalls: Array<{ location: PiCoreLocation; input: PiCoreGroomApplyInput }> = [];
	const groomCall = makeCaller(createMemoryHandlers(makeGroomContext(agentDir, projA, applyCalls)));
	const rejectedGroomCalls: Array<[string, Record<string, unknown>, string]> = [
		["memory.groomPreview", { projectCwd: outsider }, "PATH_OUTSIDE_WORKSPACE"],
		["memory.groomPreview", { projectCwd: agentDir }, "PRIVATE_PATH"],
		["memory.groomPreview", { scope: "project", projectCwd: "" }, "INVALID_PATH"],
		["memory.groomPreview", { projectCwd: linkOut }, "PATH_OUTSIDE_WORKSPACE"],
		["memory.groomPreview", { scope: "bad" }, "INVALID_ARGS"],
		["memory.groomApply", { proposalId: "g1", baselineHash: "h1", scope: "bad" }, "INVALID_ARGS"],
		[
			"memory.groomApply",
			{ proposalId: "g1", baselineHash: "h1", projectCwd: linkOut },
			"PATH_OUTSIDE_WORKSPACE",
		],
	];
	for (const [method, arg, code] of rejectedGroomCalls) {
		await expect(groomCall(method, arg)).rejects.toMatchObject({ code });
	}
});

it("updates or clears host on existing reference entry edits even when type is omitted", async () => {
	const { agentDir, projA } = await makeTwoProjects();
	const savedHosts: Array<string | undefined> = [];
	const refEntry = {
		file: "ref_hpc.md",
		name: "HPC",
		description: "HPC",
		type: "reference",
		body: "Old",
		author: "user",
		claim: "judgment",
		host: "hpc-01",
		externallyModified: false,
		hash: "h",
	};
	const port = createMemoryUserPort({
		lib: async () =>
			({
				memoryHistory: () => ({ revisions: [] }),
				listMemories: () => ({ entries: [refEntry] }),
				saveMemoryAsUser: (_loc: unknown, input: { host?: string }) => {
					savedHosts.push(input.host);
					refEntry.host = input.host ?? "";
					return { revisionId: 1, file: "ref_hpc.md", hash: "h2" };
				},
			}) as never,
	});
	const upsertCall = makeCaller(
		createMemoryHandlers({
			agentDir,
			defaultCwd: projA,
			workspaceRoots: new Set([projA]),
			emitEvent: () => undefined,
			backend: { memory: port as unknown as NonNullable<NshHostContext["backend"]["memory"]> },
		}),
	);
	const base = {
		id: "file:project:ref_hpc.md",
		scope: "project",
		projectCwd: projA,
		title: "HPC",
		content: "Old",
	};
	await upsertCall("memory.upsert", { ...base, host: "hpc-02" });
	await upsertCall("memory.upsert", { ...base, host: "" });
	expect(savedHosts).toEqual(["hpc-02", ""]);
});
