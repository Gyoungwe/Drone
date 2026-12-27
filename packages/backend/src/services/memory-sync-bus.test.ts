import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DroneEvent } from "@gyoungwe/drone-contracts/nsh-protocol";
import { expect, it } from "vitest";
import { buildAskUserMemoryProposal } from "../extensions/ask-user-memory-proposal";
import { listMemoryActivity } from "./memory-activity-log";
import { listMemoryConflicts, writeMemoryPolicy } from "./memory-conflicts-store";
import {
	estimateSyncTokens,
	MEMORY_LEDGER_CHANGED_TOPIC,
	MEMORY_SYNC_MAX_TOKENS,
	MemorySyncBus,
	routeAskUserMemoryProposal,
	upsertCoreProfileFallback,
} from "./memory-sync-bus";

it("increments monotonic ledgerVersion and isolates project broadcasts with zero cross-project leak", () => {
	const projA = join(tmpdir(), "drone-sync-workspace", "proj-a");
	const projB = join(tmpdir(), "drone-sync-workspace", "proj-b");
	const daemonEvents: DroneEvent[] = [];
	const bus = new MemorySyncBus((ev) => daemonEvents.push(ev));

	const sessAEvents: unknown[] = [];
	const sessBEvents: unknown[] = [];
	const detachA = bus.attachSession("sess-a", projA, {
		emit: (topic, payload) => {
			if (topic === MEMORY_LEDGER_CHANGED_TOPIC) sessAEvents.push(payload);
		},
	});
	const detachB = bus.attachSession("sess-b", projB, {
		emit: (topic, payload) => {
			if (topic === MEMORY_LEDGER_CHANGED_TOPIC) sessBEvents.push(payload);
		},
	});

	const ev1 = bus.publishChange({
		scope: "global",
		kind: "add",
		deltaSummary: "图表字体默认 Arial 8pt",
		activityId: "act_1",
	});
	const ev2 = bus.publishChange({
		scope: "project",
		projectCwd: projA,
		kind: "add",
		deltaSummary: "本项目使用 GRCh38 参考基因组",
		activityId: "act_2",
	});

	expect(ev1.version).toBe(1);
	expect(ev2.version).toBe(2);
	expect(daemonEvents).toHaveLength(2);
	expect(sessAEvents).toHaveLength(2);
	// Session B must ONLY see the global event, NEVER project A's event!
	expect(sessBEvents).toHaveLength(1);
	expect((sessBEvents[0] as { deltaSummary: string }).deltaSummary).toBe("图表字体默认 Arial 8pt");

	// formatDiffSince also strictly isolates projects
	const diffA = bus.formatDiffSince(0, projA);
	expect(diffA.latestVersion).toBe(2);
	expect(diffA.text).toContain("GRCh38");
	expect(diffA.text).toContain("Arial 8pt");

	const diffB = bus.formatDiffSince(0, projB);
	expect(diffB.latestVersion).toBe(1);
	expect(diffB.text).toContain("Arial 8pt");
	expect(diffB.text).not.toContain("GRCh38");

	detachA();
	detachB();
});

it("compresses large delta batches to stay strictly within 180 tokens", () => {
	const bus = new MemorySyncBus();
	for (let i = 0; i < 30; i += 1) {
		bus.publishChange({
			scope: "global",
			kind: "add",
			deltaSummary: `科研实验偏好规则编号 ${i}：所有图表必须遵循 Nature 期刊配色规范并保持矢量输出`,
		});
	}
	const diff = bus.formatDiffSince(0);
	expect(diff.text).toBeTruthy();
	expect(estimateSyncTokens(diff.text ?? "")).toBeLessThanOrEqual(MEMORY_SYNC_MAX_TOKENS);
	expect(diff.text).toContain("memory_save list");
});

it("routes ask_user preferences through L1/L2 auto-apply, locked L3 conflict, and strict_approval", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "drone-ask-route-"));
	try {
		const entry = buildAskUserMemoryProposal({
			sessionId: "sess-route",
			cwd: join(tmpdir(), "drone-sync-workspace", "bio"),
			request: {
				toolCallId: "tc-route",
				title: "Figure font preference",
				questions: [
					{
						id: "font",
						label: "Plot font",
						prompt: "Preferred font for figures",
						type: "single",
						required: true,
						options: [{ value: "arial", label: "Arial 8pt" }],
					},
				],
			},
			response: { kind: "answer", answers: { font: { values: ["arial"] } } },
		});
		expect(entry).not.toBeNull();
		if (!entry) return;

		const events: DroneEvent[] = [];
		const syncBus = new MemorySyncBus((ev) => events.push(ev));
		const emitted: unknown[] = [];
		const r1 = await routeAskUserMemoryProposal(entry, {
			autoApply: { agentDir, syncBus, applyEntry: async () => ({ file: "feedback_font.md", revisionId: 7 }) },
			emitProposal: (e) => emitted.push(e),
		});
		expect(r1.route).toBe("auto_applied");
		expect(listMemoryActivity(agentDir)).toHaveLength(1);
		expect(events.some((ev) => ev.type === "memory_ledger_changed")).toBe(true);

		const r2 = await routeAskUserMemoryProposal(entry, {
			autoApply: {
				agentDir,
				syncBus,
				findConflictingLocked: () => ({ id: "cp_deadbeef", text: "Always Helvetica 9pt" }),
				applyEntry: async () => ({ file: "should-not-run.md" }),
			},
			emitProposal: (e) => emitted.push(e),
		});
		expect(r2.route).toBe("conflict");
		expect(listMemoryConflicts(agentDir)).toHaveLength(1);

		writeMemoryPolicy(agentDir, { mode: "strict_approval" });
		const r3 = await routeAskUserMemoryProposal(entry, {
			autoApply: { agentDir, syncBus, applyEntry: async () => ({ file: "should-not-run.md" }) },
			emitProposal: (e) => emitted.push(e),
		});
		expect(r3.route).toBe("proposal");
		expect(emitted).toHaveLength(1);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it("blocks /proj vs /proj-secret prefix collision, rejects invalid core_profile projectCwd, and demotes overflow items without data loss", () => {
	const root = mkdtempSync(join(tmpdir(), "drone-sync-iso-"));
	try {
		const projA = join(root, "proj");
		const projSecret = join(root, "proj-secret");
		const bus = new MemorySyncBus();
		const aEvents: unknown[] = [];
		const offA = bus.attachSession("s-a", projA, { emit: (_t, p) => aEvents.push(p) });

		bus.publishChange({
			scope: "project",
			projectCwd: projSecret,
			kind: "add",
			deltaSummary: "SECRET_FROM_PROJ_SECRET",
		});
		expect(aEvents).toHaveLength(0);
		expect(bus.formatDiffSince(0, projA).text).toBeNull();

		expect(() =>
			bus.publishChange({
				scope: "core_profile",
				projectCwd: "relative/not-abs",
				kind: "update",
				deltaSummary: "Must not promote to global",
			}),
		).toThrow(/Invalid projectCwd/);
		offA();

		const memDir = join(root, "proj-mem");
		for (let i = 0; i < 10; i += 1) {
			upsertCoreProfileFallback(memDir, "project", {
				category: "style",
				text: `Project rule ${i}`,
				locked: i > 0,
				projectCwd: projA,
			});
		}
		const overflow = upsertCoreProfileFallback(memDir, "project", {
			category: "style",
			text: "Project rule 10",
			projectCwd: projA,
		});
		expect(overflow.demoted?.file).toMatch(/^user_demoted_cp_[0-9a-f]{8}\.md$/);
		expect(existsSync(join(memDir, overflow.demoted?.file ?? ""))).toBe(true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("P1-A: detects cross-process writes via shared disk journal, isolates /projA vs /projA-secret, and stays <= 180 tokens", () => {
	const root = mkdtempSync(join(tmpdir(), "drone-sync-xproc-"));
	try {
		const agentDir = join(root, "agent");
		const projA = join(root, "projA");
		const projASecret = join(root, "projA-secret");
		const busA = new MemorySyncBus(undefined, { agentDir });
		const busB = new MemorySyncBus(undefined, { agentDir });

		const sessAEvents: unknown[] = [];
		const sessSecretEvents: unknown[] = [];
		const offA = busA.attachSession("sess-a", projA, {
			emit: (topic, payload) => {
				if (topic === MEMORY_LEDGER_CHANGED_TOPIC) sessAEvents.push(payload);
			},
		});
		const offSecret = busA.attachSession("sess-secret", projASecret, {
			emit: (topic, payload) => {
				if (topic === MEMORY_LEDGER_CHANGED_TOPIC) sessSecretEvents.push(payload);
			},
		});

		// Process B writes a global memory and a /projA memory
		busB.publishChange({ scope: "global", kind: "add", deltaSummary: "全局图例字号 8pt" });
		busB.publishChange({
			scope: "project",
			projectCwd: projA,
			kind: "add",
			deltaSummary: "ProjA 专属参数 alpha=0.05",
		});

		// Process A polls external changes immediately
		const imported = busA.pollExternalChanges();
		expect(imported).toBe(2);
		expect(sessAEvents).toHaveLength(2);
		expect(sessSecretEvents).toHaveLength(1);
		expect((sessSecretEvents[0] as { deltaSummary: string }).deltaSummary).toBe("全局图例字号 8pt");

		// Second poll with no new writes is a zero-import no-op
		expect(busA.pollExternalChanges()).toBe(0);

		const diffA = busA.formatDiffSince(0, projA);
		expect(diffA.text).toContain("全局图例字号 8pt");
		expect(diffA.text).toContain("ProjA 专属参数 alpha=0.05");
		expect(estimateSyncTokens(diffA.text ?? "")).toBeLessThanOrEqual(MEMORY_SYNC_MAX_TOKENS);

		const diffSecret = busA.formatDiffSince(0, projASecret);
		expect(diffSecret.text).toContain("全局图例字号 8pt");
		expect(diffSecret.text).not.toContain("ProjA 专属参数");

		offA();
		offSecret();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
