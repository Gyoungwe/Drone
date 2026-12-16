import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { MemoryReceiptLedger } from "../extensions/memory-receipts";
import type {
	PiCoreLibrary,
	PiCoreLocation,
	PiCoreResolveMemoryProposalInput,
} from "../extensions/pi-core-library";
import { createMemoryHandlers } from "../nsh-host/handlers/memory";
import type { NshHostContext, RpcHandler } from "../nsh-host/types";
import { resolveGlobalMemoryDir } from "./memory-global-dir";
import { createMemoryServicePort } from "./memory-port";
import { createMemoryUserPort } from "./memory-user-port";

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

function makeFakePiCoreLib(
	seenUserPortDirs: Array<string | null | undefined>,
	seenReceiptDirs: Array<string | null | undefined>,
): PiCoreLibrary {
	const revision = {
		id: 1,
		at: new Date().toISOString(),
		actor: null,
		action: "save",
		file: "g.md",
		before: null,
		afterHash: "h1",
	};
	return {
		memoryHistory: (loc: PiCoreLocation) => {
			if (loc.layer === "global") {
				seenUserPortDirs.push(loc.globalDir);
				seenReceiptDirs.push(loc.globalDir);
			}
			return { revisions: [revision] };
		},
		listMemories: (loc: PiCoreLocation) => {
			if (loc.layer === "global") seenUserPortDirs.push(loc.globalDir);
			return { entries: [] };
		},
	} as unknown as PiCoreLibrary;
}

function makeProposalContext(
	agentDir: string,
	projectDir: string,
	seenProposalDirs: Array<string | null | undefined>,
): NshHostContext {
	return {
		agentDir,
		defaultCwd: projectDir,
		workspaceRoots: new Set([projectDir]),
		emitEvent: () => undefined,
		backend: {
			decisionFeedback: {
				listPendingMemoryProposals: () => [
					{
						traceId: "tr-g1",
						sessionId: "s1",
						cwd: projectDir,
						worthMemory: true,
						worthVault: false,
						createdAt: 1,
						suggestedTitle: "Global pref",
						suggestedContent: "Always use SI units",
					},
				],
				resolveDecisionOutcome: vi.fn(async () => true),
			},
			memory: {
				entries: async () => ({ projectAvailable: true, project: [], global: [] }),
				resolveProposal: async (input: PiCoreResolveMemoryProposalInput) => {
					seenProposalDirs.push(input.globalDir);
					return {
						traceId: input.proposal.traceId,
						choice: input.choice,
						userAction: "accepted",
						outcomeEmitted: false,
						saved: { layer: "global", file: "g.md", revisionId: 1 },
					};
				},
			} as unknown as NonNullable<NshHostContext["backend"]["memory"]>,
		},
	};
}

it("expands ~, resolves absolute and relative paths, honors env precedence, and falls back to default", async () => {
	const root = await makeTempDir("global-mem-dir-");
	const home = join(root, "home");
	const agentDir = join(root, "agent");
	const settingsPath = join(agentDir, "settings.json");
	const absDir = join(root, "abs-memory");
	await mkdir(home, { recursive: true });
	await mkdir(agentDir, { recursive: true });

	expect(resolveGlobalMemoryDir({ agentDir, home, env: {} })).toBe(join(agentDir, "pi-core", "memory"));

	await writeFile(settingsPath, JSON.stringify({ "pi-core": { globalMemoryDir: "~/shared-memory" } }));
	expect(resolveGlobalMemoryDir({ agentDir, home, env: {} })).toBe(join(home, "shared-memory"));

	await writeFile(settingsPath, JSON.stringify({ "pi-core": { globalMemoryDir: "~\\win-memory" } }));
	expect(resolveGlobalMemoryDir({ agentDir, home, env: {} })).toBe(join(home, "win-memory"));

	await writeFile(settingsPath, JSON.stringify({ "pi-core": { globalMemoryDir: absDir } }));
	expect(resolveGlobalMemoryDir({ agentDir, home, env: {} })).toBe(resolve(absDir));

	await writeFile(settingsPath, JSON.stringify({ "pi-core": { globalMemoryDir: "lab/memory" } }));
	expect(resolveGlobalMemoryDir({ agentDir, home, env: {} })).toBe(resolve(home, "lab/memory"));

	await writeFile(settingsPath, JSON.stringify({ "pi-core": { globalMemoryDir: "   " } }));
	expect(resolveGlobalMemoryDir({ agentDir, home, env: {} })).toBe(join(agentDir, "pi-core", "memory"));

	await writeFile(settingsPath, JSON.stringify({ "pi-core": { globalMemoryDir: absDir } }));
	expect(
		resolveGlobalMemoryDir({
			agentDir,
			home,
			env: { PI_CORE_GLOBAL_MEMORY_DIR: "~/env-override-memory" },
		}),
	).toBe(join(home, "env-override-memory"));
});

it("resolves identical globalMemoryDir across memory-user-port, memory-receipts, and handlers/memory", async () => {
	const root = await makeTempDir("global-mem-sync-");
	const agentDir = join(root, "agent");
	const projectDir = join(root, "project");
	const customGlobal = join(root, "custom-global-memory");
	await mkdir(agentDir, { recursive: true });
	await mkdir(projectDir, { recursive: true });
	await writeFile(
		join(agentDir, "settings.json"),
		JSON.stringify({ "pi-core": { globalMemoryDir: customGlobal } }),
	);

	const seenUserPortDirs: Array<string | null | undefined> = [];
	const seenReceiptDirs: Array<string | null | undefined> = [];
	const seenProposalDirs: Array<string | null | undefined> = [];
	const lib = makeFakePiCoreLib(seenUserPortDirs, seenReceiptDirs);

	const port = createMemoryUserPort({ lib: async () => lib }, { agentDir: () => agentDir });
	await port.entries(null);

	seenReceiptDirs.length = 0;
	const ledger = new MemoryReceiptLedger(
		join(root, "receipts.jsonl"),
		{ lib: async () => lib },
		() => agentDir,
	);
	expect(
		await ledger.record("s1", projectDir, {
			action: "save",
			layer: "global",
			file: "g.md",
			revisionId: 1,
			hash: "h1",
			sessionId: "s1",
		}),
	).toBe(true);

	const ctx = makeProposalContext(agentDir, projectDir, seenProposalDirs);
	const handlers = createMemoryHandlers(ctx) as Record<string, RpcHandler>;
	const resolveProposal = handlers["memory.resolveProposal"];
	if (!resolveProposal) throw new Error("Missing memory.resolveProposal handler");
	await resolveProposal("tr-g1", "accept_global");

	const expected = resolve(customGlobal);
	expect(seenUserPortDirs.length).toBeGreaterThan(0);
	expect(seenUserPortDirs.every((d) => d === expected)).toBe(true);
	expect(seenReceiptDirs).toEqual([expected]);
	expect(seenProposalDirs).toEqual([expected]);

	const seenPortResolveDirs: Array<string | null | undefined> = [];
	const servicePort = createMemoryServicePort(
		{
			lib: async () =>
				({
					...lib,
					resolveMemoryProposal: (input: PiCoreResolveMemoryProposalInput) => {
						seenPortResolveDirs.push(input.globalDir);
						return {
							traceId: input.proposal.traceId,
							choice: input.choice,
							userAction: "accepted",
							outcomeEmitted: false,
						};
					},
				}) as unknown as PiCoreLibrary,
		},
		{ agentDir: () => agentDir },
	);
	await servicePort.resolveProposal?.({
		proposal: { traceId: "tr-g2", name: "Global", body: "Rule" },
		choice: "global",
		projectPath: projectDir,
	});
	expect(seenPortResolveDirs).toEqual([expected]);
});
