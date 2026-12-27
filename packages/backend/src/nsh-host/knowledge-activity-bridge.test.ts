import type { SessionEvent } from "@drone/shared";
import { expect, it } from "vitest";
import type { BackendServices } from "../create-backend";
import { bridgeBackendEvents } from "./events-bridge";
import type { DroneEvent } from "./types";

function makeBridgeHarness() {
	let listener: ((sessionId: string, event: SessionEvent) => void) | undefined;
	const emitted: DroneEvent[] = [];
	const cwds = new Map([
		["s-proj-a", "/tmp/project-a"],
		["s-proj-b", "/tmp/project-b"],
	]);
	const backend = {
		sessions: {
			onEvent: (fn: (sessionId: string, event: SessionEvent) => void) => {
				listener = fn;
				return () => {
					listener = undefined;
				};
			},
			registry: { get: (sessionId: string) => ({ cwd: cwds.get(sessionId) }) },
		},
	} as unknown as Partial<BackendServices>;
	const detach = bridgeBackendEvents(backend, (event) => emitted.push(event));
	const emitWiki = (
		sessionId: string,
		toolCallId: string,
		details: Record<string, unknown>,
		args?: unknown,
	) => {
		if (args !== undefined) {
			listener?.(sessionId, {
				type: "tool_execution_start",
				toolCallId,
				toolName: "knowledge_wiki",
				args,
			} as never);
		}
		listener?.(sessionId, {
			type: "tool_execution_end",
			toolCallId,
			toolName: "knowledge_wiki",
			isError: false,
			result: { details },
		} as never);
	};
	const knowledgeEvents = () =>
		emitted.filter(
			(e): e is Extract<DroneEvent, { type: "knowledge_activity" }> => e.type === "knowledge_activity",
		);
	return { knowledgeEvents, emitWiki, detach };
}

it("emits deduplicated k1_created and k2_appended knowledge_activity events with projectCwd isolation", () => {
	const { knowledgeEvents, emitWiki, detach } = makeBridgeHarness();
	const k1 = {
		id: "11111111-1111-4111-8111-111111111111",
		status: "applied",
		tier: "K1",
		autoApplied: true,
		path: "Wiki/scrna-qc.md",
		title: "scRNA QC Protocol",
		afterHash: "hash-k1-abc",
	};
	emitWiki("s-proj-a", "tc-k1", k1, { action: "propose", path: "Wiki/scrna-qc.md" });
	emitWiki("s-proj-a", "tc-k1-dup", k1);
	emitWiki(
		"s-proj-b",
		"tc-k2",
		{
			id: "22222222-2222-4222-8222-222222222222",
			status: "applied",
			tier: "K2",
			autoApplied: true,
			path: "Wiki/deseq2.md",
			title: "DESeq2 Notes",
			afterHash: "hash-k2-def",
		},
		{ action: "propose", path: "Wiki/deseq2.md" },
	);

	expect(knowledgeEvents()).toEqual([
		{
			type: "knowledge_activity",
			action: "k1_created",
			id: "11111111-1111-4111-8111-111111111111",
			relPath: "Wiki/scrna-qc.md",
			title: "scRNA QC Protocol",
			tier: "K1",
			afterHash: "hash-k1-abc",
			projectCwd: "/tmp/project-a",
		},
		{
			type: "knowledge_activity",
			action: "k2_appended",
			id: "22222222-2222-4222-8222-222222222222",
			relPath: "Wiki/deseq2.md",
			title: "DESeq2 Notes",
			tier: "K2",
			afterHash: "hash-k2-def",
			projectCwd: "/tmp/project-b",
		},
	]);
	detach();
});

it("emits k3_staged for pending proposals and ignores review_status or unsafe paths", () => {
	const { knowledgeEvents, emitWiki, detach } = makeBridgeHarness();
	emitWiki("s-proj-a", "tc-k3", {
		id: "33333333-3333-4333-8333-333333333333",
		status: "pending",
		tier: "K3",
		path: "Wiki/atac-peaks.md",
		title: "ATAC Peak Calling",
		afterHash: "hash-k3-ghi",
	});
	emitWiki(
		"s-proj-a",
		"tc-status",
		{ id: "44444444-4444-4444-8444-444444444444", status: "pending", tier: "K3", path: "Wiki/ignore.md" },
		{ action: "review_status" },
	);
	emitWiki("s-proj-a", "tc-escape", {
		id: "55555555-5555-4555-8555-555555555555",
		status: "applied",
		tier: "K1",
		autoApplied: true,
		path: "../escape.md",
	});

	expect(knowledgeEvents()).toEqual([
		{
			type: "knowledge_activity",
			action: "k3_staged",
			id: "33333333-3333-4333-8333-333333333333",
			relPath: "Wiki/atac-peaks.md",
			title: "ATAC Peak Calling",
			tier: "K3",
			afterHash: "hash-k3-ghi",
			projectCwd: "/tmp/project-a",
		},
	]);
	detach();
});
