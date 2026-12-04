import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HandoffReviewFile } from "@drone/shared";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import {
	DELIVERY_CHECK_CHANNEL,
	type DeliveryCheckRequest,
	makeDeliverFilesTool,
} from "@gyoungwe/drone-harness/deliver-files";
import { BotRuntime } from "../../src/bots/runtime";
import { DeliveryGate } from "../../src/handoffs/delivery-gate";
import type { ReportInput } from "../../src/handoffs/evidence";
import type { SubagentDefinition } from "../../src/tools/subagent/agents";
import { SHIPPED_BOTS } from "./bundled-bots";
import { type TestKeychain, testKeychain } from "./test-keychain";

/** T664 unit fixture: a real BotRuntime over the shipped bots, runs started the way the runner starts them. */

export const BRIEF = {
	goal: "Which genes change between treated and control?",
	scope: "Only the registered counts v3",
	acceptance: "Result table with direction declared",
	verification: "Review bot passes it",
	deliverables: "Result table path",
};

type ModelRef = { provider: string; id: string };
const SAME: ModelRef = { provider: "prov-a", id: "m1" };

export interface WorkOptions {
	reviewFiles?: HandoffReviewFile[];
	requester?: ModelRef;
	reviewer?: ModelRef;
	task?: string;
}

function makeGateDeliver(bots: BotRuntime, cwd: string) {
	const bus = createEventBus();
	const deliveryGate = new DeliveryGate(bots.handoffs);
	bus.on(DELIVERY_CHECK_CHANNEL, (payload) => {
		const req = payload as DeliveryCheckRequest;
		const reply = req.claim();
		void deliveryGate
			.check(req.paths, req.ref, req.cwd)
			.then((reviewed) => reply({ ok: true, reviewed: Object.fromEntries(reviewed) }))
			.catch((error: unknown) =>
				reply({ ok: false, error: error instanceof Error ? error.message : String(error) }),
			);
	});
	const deliverTool = makeDeliverFilesTool(bus);
	return (files: Array<{ path: string }>, extra: Record<string, unknown> = {}) =>
		deliverTool.execute(`call-${randomUUID()}`, { files, ...extra } as never, undefined, undefined, {
			cwd,
		} as never);
}

export async function gateHost(options: { maxRuns?: number; keychain?: TestKeychain | null } = {}) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-review-gate-")));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(agentDir);
	await mkdir(cwd);
	// T666: a working system keychain unless a test passes its own (or null = none).
	const keychain = options.keychain === undefined ? testKeychain() : options.keychain;
	const bots = new BotRuntime({
		agentDir: () => agentDir,
		bundled: () => SHIPPED_BOTS,
		keyProtector: () => keychain ?? undefined,
		keyDir: () => join(root, "user-data"),
		...(options.maxRuns ? { maxRuns: options.maxRuns } : {}),
	});
	const agents = await bots.discover(cwd, { projectTrusted: false });
	const find = (name: string) => {
		const agent = agents.find((item) => item.name === name);
		if (!agent) throw new Error(`no ${name}`);
		return agent;
	};
	const work = async (agent: SubagentDefinition, opts: WorkOptions = {}) => {
		const session = {
			sessionId: randomUUID(),
			model: opts.reviewer ?? SAME,
			sessionManager: { appendCustomEntry: () => undefined },
		};
		const handle = await bots.runs.start(
			{
				agent,
				task: opts.task ?? "Run the work",
				cwd,
				parentSessionId: "main-session",
				brief: BRIEF,
				model: opts.requester ?? SAME,
				...(opts.reviewFiles ? { reviewFiles: opts.reviewFiles } : {}),
			},
			session,
		);
		const runId = bots.runs.liveIdentity(session.sessionId)?.runId ?? "";
		return {
			runId,
			sessionId: session.sessionId,
			record: async () => bots.handoffs.get(runId),
			submit: (input: ReportInput) => bots.handoffs.submit(runId, input),
			finish: (aborted = false) => handle?.finish({ exitCode: 0, artifactPaths: {} }, aborted),
		};
	};
	const deliver = makeGateDeliver(bots, cwd);
	return {
		root,
		keychain,
		agentDir,
		cwd,
		bots,
		agents,
		find,
		work,
		deliver,
		cleanup: () => rm(root, { recursive: true, force: true }),
	};
}

export const passReport = (path: string, verdict: ReportInput["verdict"] = "pass"): ReportInput => ({
	verdict,
	summary: `Reviewed: ${verdict}`,
	evidence: [{ kind: "file", path, label: "reviewed file" }],
});
