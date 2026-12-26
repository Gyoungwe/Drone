import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { SessionMessage } from "@drone/shared";
import { afterEach, expect, it } from "vitest";
import { defaultExtensionRoots, loadPiBotsStoreSync } from "../extensions/pi-bots-bridge";
import type { PiBotsHandoffRecord, PiBotsRunRecord } from "../extensions/pi-bots-store";
import { RECEIPT_TYPE } from "../session/custom-entries";
import type { RegisteredSession } from "../session/registry";
import { preloadReceiptScope, replayReceiptsWithStore } from "./receipt-replay";
import { persistReceipt, resolveReceiptContext } from "./receipt-store";

const tempDirs: string[] = [];
const REPO_PI_BOTS_DIR = resolve(
	import.meta.dirname,
	"../../../../extension-packages/node_modules/@gyoungwe/pi-bots",
);

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeFakeSessionManager() {
	const entries: Array<{
		id: string;
		type: string;
		customType?: string;
		data?: unknown;
		message?: { role: string };
	}> = [{ id: "m1", type: "message", message: { role: "assistant" } }];
	let seq = 1;
	return {
		entries,
		getBranch: () => entries,
		getEntries: () => entries,
		appendCustomEntry: (customType: string, data: unknown) => {
			seq += 1;
			const id = `c${seq}`;
			entries.push({ id, type: "custom", customType, data });
			return id;
		},
	};
}

async function seedPackagedFixture() {
	const bundleDir = makeTempDir("drone-packaged-bundle-");
	const packagedScopeDir = join(bundleDir, "extension-packages", "node_modules", "@gyoungwe");
	mkdirSync(packagedScopeDir, { recursive: true });
	symlinkSync(REPO_PI_BOTS_DIR, join(packagedScopeDir, "pi-bots"), "dir");

	const projectDir = makeTempDir("drone-packaged-proj-");
	const agentDir = makeTempDir("drone-packaged-agent-");
	const botsDir = join(agentDir, "pi-bots");
	const handoffsDir = join(botsDir, "handoffs");
	mkdirSync(handoffsDir, { recursive: true });

	const { DatabaseSync } = await import("node:sqlite");
	const db = new DatabaseSync(join(botsDir, "plans.sqlite"));
	db.exec(`
		CREATE TABLE plans (plan_id TEXT PRIMARY KEY, project_dir TEXT, title TEXT, status TEXT, created_at TEXT, updated_at TEXT, payload_json TEXT);
		CREATE TABLE tickets (ticket_id TEXT PRIMARY KEY, plan_id TEXT, kind TEXT, status TEXT, assignee_bot_id TEXT, child_session_id TEXT, blind_visibility TEXT, created_at TEXT, updated_at TEXT, payload_json TEXT);
	`);
	db.close();

	const run: PiBotsRunRecord = {
		v: 1,
		runId: "run-pkg-1",
		rootRunId: "run-pkg-1",
		dispatchId: "disp-pkg-1",
		parentSessionId: "parent-pkg-1",
		sessionId: "child-pkg-1",
		from: "main",
		to: "review",
		cwd: projectDir,
		state: "finished",
		status: "completed",
		outcome: "succeeded",
		handoffId: "ho-pkg-1",
		revision: 2,
		depth: 1,
		round: 1,
		task: "Independent review",
		tokenUsage: 10,
		startedAt: "2026-12-26T12:00:00.000Z",
		finishedAt: "2026-12-26T12:01:00.000Z",
		lastActivityAt: "2026-12-26T12:01:00.000Z",
	};
	const handoff: PiBotsHandoffRecord = {
		v: 2,
		id: "ho-pkg-1",
		runId: "run-pkg-1",
		rootRunId: "run-pkg-1",
		dispatchId: "disp-pkg-1",
		sessionId: "child-pkg-1",
		botId: "review",
		isReview: true,
		bundledReview: true,
		outcome: "succeeded",
		verdict: "pass",
		scientificVerdict: "no_signal_detected",
		reportSource: "child",
		summary: "Independent review passed with global null verdict.",
		evidence: [],
		findings: [],
		candidates: [],
		reviewedFiles: [],
		droppedWithoutEvidence: 0,
		createdAt: "2026-12-26T12:01:00.000Z",
		signed: true,
	};
	writeFileSync(join(botsDir, "runs.json"), JSON.stringify({ v: 1, runs: { "run-pkg-1": run } }), "utf8");
	writeFileSync(join(handoffsDir, "ho-pkg-1.json"), JSON.stringify(handoff), "utf8");
	return { bundleDir, projectDir, agentDir, run, handoff };
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

it("resolves sibling packaged extension-packages without DRONE_NSH_HOST_BUNDLE_DIR when plans.sqlite exists", async () => {
	const prevBundleDir = process.env.DRONE_NSH_HOST_BUNDLE_DIR;
	delete process.env.DRONE_NSH_HOST_BUNDLE_DIR;
	try {
		const { bundleDir, projectDir, agentDir, run, handoff } = await seedPackagedFixture();
		const roots = defaultExtensionRoots(bundleDir);
		expect(roots[0]).toBe(resolve(join(bundleDir, "extension-packages", "node_modules")));
		expect(roots[1]).toBe(resolve(join(bundleDir, "node_modules")));
		const store = loadPiBotsStoreSync(roots);
		expect(store).toBeDefined();

		const manager = makeFakeSessionManager();
		const parent = {
			cwd: projectDir,
			readOnly: false,
			session: { sessionId: "parent-pkg-1", sessionManager: manager },
		} as unknown as RegisteredSession;

		const context = await resolveReceiptContext(parent, run, agentDir, store as never, roots);
		expect(context).not.toBeNull();
		expect(context?.anchorId).toBeDefined();
		if (!context) throw new Error("expected receipt context");

		const snapshot = persistReceipt(context, run, handoff, "signed", agentDir, roots);
		expect(snapshot?.receipt?.verification).toBe("signed");
		expect(snapshot?.receipt?.scientificVerdict).toBe("no_signal_detected");
		const persisted = manager.entries.filter((e) => e.customType === RECEIPT_TYPE);
		expect(persisted).toHaveLength(1);
		expect((persisted[0]?.data as Record<string, unknown>)?.scientificVerdict).toBe("no_signal_detected");

		const raw: SessionMessage[] = [
			{
				role: "assistant",
				text: "",
				thinking: "",
				images: [],
				timestamp: 1_700_000_000_000,
				tools: [
					{
						id: "tc-1",
						name: "subagent",
						args: '{"bot":"review"}',
						output: "ok",
						isError: false,
						details: { runId: "run-pkg-1" },
					},
				],
			},
		];
		const scope = await preloadReceiptScope(
			agentDir,
			raw,
			{ sessionId: "parent-pkg-1", cwd: projectDir },
			roots,
		);
		expect(scope.plansLoaded).toBe(true);
		expect(scope.plansFailed).toBeUndefined();
		const replayed = replayReceiptsWithStore([], raw, scope, agentDir);
		expect(replayed).toHaveLength(1);
		expect(replayed[0]?.subagentHandoff?.receipt?.runId).toBe("run-pkg-1");
		expect(replayed[0]?.subagentHandoff?.receipt?.scientificVerdict).toBe("no_signal_detected");
	} finally {
		if (prevBundleDir !== undefined) process.env.DRONE_NSH_HOST_BUNDLE_DIR = prevBundleDir;
		else delete process.env.DRONE_NSH_HOST_BUNDLE_DIR;
	}
});
