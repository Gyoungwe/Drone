import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import type { BackendServices } from "../create-backend";
import { attachCapabilityAcquireBridge } from "../extensions/capability-acquire-bridge";
import type { EventBus } from "../extensions/host-events";
import { createOpsHandlers } from "../nsh-host/handlers/ops";
import { ApprovalService } from "../services/approvals";
import { createEventBus, DefaultResourceLoader, SettingsManager } from "../session-engine/sdk";
import { resolveScienceCacheDir } from "./science-fetch";
import { getSciencePack, SCIENCE_SKILLS_REPO } from "./science-packs";

export const tick = () => new Promise((r) => setTimeout(r, 15));

export async function makeProposalSandbox(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await mkdtemp(join(tmpdir(), "drone-res-prop-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "proj");
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(cwd, { recursive: true })]);
	const cacheDir = resolveScienceCacheDir(agentDir);
	for (const skillId of getSciencePack("literature")?.skills ?? []) {
		const dir = join(cacheDir, "skills", skillId);
		await mkdir(dir, { recursive: true });
		await writeFile(
			join(dir, "SKILL.md"),
			`---\nname: ${skillId.replaceAll("_", "-")}\ndescription: Fixture ${skillId}\n---\n# ${skillId}\n`,
		);
	}
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	return { root, agentDir, cwd };
}

export async function seedLegacyAlphaGenomeSkill(agentDir: string) {
	const dir = join(agentDir, "skills", "alphagenome_single_variant_analysis");
	await mkdir(dir, { recursive: true });
	await writeFile(
		join(dir, "SKILL.md"),
		"---\nname: alphagenome-single-variant-analysis\ndescription: Legacy\n---\n",
	);
	await writeFile(
		join(dir, ".drone-source.json"),
		JSON.stringify({ schemaVersion: 1, sourceRepo: SCIENCE_SKILLS_REPO }),
	);
	const replacementDir = join(agentDir, "skills", "alphagenome_model");
	await mkdir(replacementDir, { recursive: true });
	await writeFile(
		join(replacementDir, "SKILL.md"),
		"---\nname: alphagenome-model\ndescription: Active replacement\n---\n",
	);
}

type AcquireToolFactory = (
	bus?: Pick<EventBus, "emit">,
	getTools?: () => readonly string[],
) => {
	execute: (
		id: string,
		input: never,
		signal: AbortSignal | undefined,
		update: never,
		ctx: never,
	) => Promise<{ details: unknown }>;
};

export async function createProposalHarness(
	agentDir: string,
	cwd: string,
	makeTool: AcquireToolFactory,
	opts: { interactive?: boolean; projectTrusted?: boolean } = {},
) {
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted: opts.projectTrusted ?? true }),
	});
	await resourceLoader.reload();
	const approvals = new ApprovalService();
	const gate = approvals.createGate();
	gate.bindSession("sess-prop-1");
	approvals.register("sess-prop-1", gate);
	const unsubReq = approvals.onRequest(() => undefined);
	const ops = createOpsHandlers({
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		backend: { approvals } as unknown as Partial<BackendServices>,
		emitEvent: () => undefined,
	});
	const approveAction = ops["ops.approveAction"];
	if (!approveAction) throw new Error("missing ops.approveAction");
	const reloadMcpSessions = vi.fn(async () => undefined);
	const reloadResourceLoader = vi.fn(async () => {
		await resourceLoader.reload();
	});
	let resetTurn: (() => void) | undefined;
	const bus = createEventBus();
	const detach = attachCapabilityAcquireBridge(
		bus as unknown as EventBus,
		{ cwd, projectTrusted: opts.projectTrusted ?? true },
		{
			agentDir,
			defaultCwd: cwd,
			projectTrusted: () => opts.projectTrusted ?? true,
			confirm: opts.interactive === false ? undefined : (t, m, meta) => gate.confirm(t, m, meta),
			reloadResourceLoader,
			reloadMcpSessions,
			getLoadedSkills: () => resourceLoader.getSkills().skills.map((s) => s.name),
			getRegisteredTools: () => ["read", "bash", "capability_acquire"],
			onRegisterTurnReset: (fn) => {
				resetTurn = fn;
				return () => {
					resetTurn = undefined;
				};
			},
		},
	);
	const tool = makeTool(bus, () => ["read", "bash", "capability_acquire"]);
	const exec = (input: Record<string, unknown>) =>
		tool.execute(
			"tc-1",
			input as never,
			undefined,
			undefined as never,
			{
				cwd,
				isProjectTrusted: () => opts.projectTrusted ?? true,
			} as never,
		);
	return {
		exec,
		approvals,
		approveAction,
		resourceLoader,
		reloadResourceLoader,
		reloadMcpSessions,
		resetTurn: () => resetTurn?.(),
		cleanup: () => {
			detach();
			unsubReq();
			approvals.dispose();
		},
	};
}
