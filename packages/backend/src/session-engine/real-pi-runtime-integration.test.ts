import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { McpTransport } from "@earendil-works/pi-mcp";
import type { PluginPreviewResult, PluginsInstallResult } from "@gyoungwe/drone-contracts/nsh-protocol";
import { afterEach, expect, it, vi } from "vitest";
import type { AccountStore } from "../extensions/account-store";
import { BUNDLED_EXTENSIONS, bundledExtensionPaths, readBundledExtensions } from "../extensions/bundled";
import { createPluginHandlers } from "../nsh-host/handlers/plugins";
import { createDefaultPluginAccountsDeps } from "../nsh-host/handlers/plugins-accounts";
import type { NshHostContext } from "../nsh-host/types";
import {
	buildBuiltinPackManifest,
	computePreviewDigest,
	getSciencePack,
	PluginInstallTransactionManager,
	PluginRegistryStore,
	resolveScienceCacheDir,
	type SafeSourceFile,
} from "../plugins";
import type { GrantService } from "../plugins/grant-service";
import {
	applyManagedEnvHintSection,
	buildManagedCredentialsSection,
	collectActiveManagedEnvKeys,
	collectOtherProjectProviders,
	MANAGED_ENV_HINT_SECTION,
} from "../plugins/managed-env-hint";
import { wirePluginSecurityRuntime } from "../plugins/runtime-wiring";
import { SecretInjector } from "../plugins/secret-injector";
import { registerHostPluginSecurityContext } from "../plugins/session-skill-env";
import { SecretRedactor } from "../plugins/stream-redactor";
import { ProjectResourceLoader } from "../project/trust-loader";
import { HostMcpTransportPool } from "./mcp-transport-pool";
import { createPluginSecurityExtensions, createPluginSkillBashTool } from "./plugin-bash-runtime";
import { DefaultResourceLoader, type McpServerEntry, SettingsManager } from "./sdk";

const WORKSPACE_MODULES = resolve(import.meta.dirname, "../../../../node_modules");
const EXT_MODULES = resolve(import.meta.dirname, "../../../../extension-packages/node_modules");
const MANAGED_NOTICE_MARKER = "<!-- drone-host-managed-credentials -->";
const OPENALEX_SKILL_FIXTURE =
	"---\nname: literature-search-openalex\ndescription: Search OpenAlex works.\n---\n# OpenAlex\nStore your API key in `~/.env` following the safe credentials protocol.\n";
const PROVIDER_META = {
	openalex: { domains: ["api.openalex.org"], envKeys: ["OPENALEX_API_KEY"] },
	ncbi: { domains: ["eutils.ncbi.nlm.nih.gov"], envKeys: ["NCBI_API_KEY"] },
} as const;

type OnTestFinished = (fn: () => Promise<void> | void) => void;
const noop = () => undefined;
afterEach(() => vi.unstubAllEnvs());

async function makeTempSandbox(prefix: string, onTestFinished: OnTestFinished) {
	const root = await mkdtemp(join(tmpdir(), prefix));
	const [agentDir, cwdA, cwdB] = [
		join(root, "agent"),
		join(root, "confidential-proj-alpha-913"),
		join(root, "project-beta"),
	];
	await Promise.all([agentDir, cwdA, cwdB].map((dir) => mkdir(dir, { recursive: true })));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	return { root, agentDir, cwdA, cwdB };
}

function literatureManifestAndFiles() {
	const pack = getSciencePack("literature");
	if (!pack) throw new Error("missing builtin literature pack");
	const manifest = buildBuiltinPackManifest(pack);
	const files: SafeSourceFile[] = pack.skills.map((skillId) => {
		const text =
			skillId === "literature_search_openalex"
				? OPENALEX_SKILL_FIXTURE
				: `---\nname: ${skillId.replaceAll("_", "-")}\ndescription: Fixture ${skillId}\n---\n# ${skillId}\n`;
		const content = Buffer.from(text, "utf8");
		return {
			relativePath: `skills/${skillId}/SKILL.md`,
			content,
			sizeBytes: content.byteLength,
			sha256: createHash("sha256").update(content).digest("hex"),
		};
	});
	return { pack, manifest, files };
}

async function seedLiteratureCacheFixture(agentDir: string) {
	const { pack, files } = literatureManifestAndFiles();
	const cacheDir = resolveScienceCacheDir(agentDir);
	for (const skillId of pack.skills) {
		const skillDir = join(cacheDir, "skills", skillId);
		await mkdir(skillDir, { recursive: true });
		const entry = files.find((f) => f.relativePath === `skills/${skillId}/SKILL.md`);
		await writeFile(join(skillDir, "SKILL.md"), entry?.content ?? "", "utf8");
	}
}

function createRealLoader(cwd: string, agentDir: string) {
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
	return new DefaultResourceLoader({ cwd, agentDir, settingsManager });
}

async function setupSecuritySandbox(prefix: string, onTestFinished: OnTestFinished) {
	const sandbox = await makeTempSandbox(prefix, onTestFinished);
	const { manifest, files } = literatureManifestAndFiles();
	await new PluginInstallTransactionManager(sandbox.agentDir).install({
		manifest,
		files,
		scope: "global",
		expectedPreviewDigest: computePreviewDigest({ manifest, files, scope: "global" }),
	});
	const deps = createDefaultPluginAccountsDeps(sandbox.agentDir);
	const redactor = new SecretRedactor();
	const injector = new SecretInjector(deps.accountStore, deps.grantService, redactor);
	const registry = new PluginRegistryStore(sandbox.agentDir);
	onTestFinished(
		registerHostPluginSecurityContext(sandbox.agentDir, { ...deps, injector, redactor, registry }),
	);
	return { ...sandbox, deps, redactor, registry };
}

const saveApiKey = (store: AccountStore, provider: "openalex" | "ncbi", apiKey: string) =>
	store.saveAccount({ provider, label: provider, method: "api_key", secret: { apiKey } });

const grantEnv = (
	gs: GrantService,
	accountId: string,
	provider: "openalex" | "ncbi",
	target: "builtin:literature" | "tooluniverse",
	projectCwd?: string,
) =>
	gs.createGrant({
		accountId,
		provider,
		consumerKind: target === "tooluniverse" ? "mcp_server" : "plugin",
		consumerId: target,
		scope: projectCwd ? "project" : "global",
		...(projectCwd ? { projectCwd } : {}),
		...PROVIDER_META[provider],
		delivery: "env",
	});

function makeCapturingMcpPool() {
	const captured: McpServerEntry[] = [];
	const transport: McpTransport = {
		start: async () => undefined,
		send: async () => undefined,
		close: async () => undefined,
		onMessage: () => noop,
		onError: () => noop,
		onClose: () => noop,
	};
	const pool = new HostMcpTransportPool({
		idleTtlMs: 0,
		baseFactory: (entry) => {
			captured.push(entry);
			return transport;
		},
	});
	return { pool, captured };
}

function runToolResultRedactor(agentDir: string, cwd: string, event: unknown): unknown {
	const ext = createPluginSecurityExtensions(agentDir, cwd, { includeEnvHint: false })[0];
	if (!ext) throw new Error("missing plugin-tool-result-redactor extension");
	const factory = typeof ext === "function" ? ext : ext.factory;
	let handler: ((ev: unknown) => unknown) | undefined;
	factory({
		on: (name: string, fn: (ev: unknown) => unknown) => {
			if (name === "tool_result") handler = fn;
		},
	} as never);
	return handler?.(event);
}

async function verifyRealBashSecret(
	agentDir: string,
	cwdB: string,
	oaSecret: string,
	redactor: SecretRedactor,
) {
	const bashTool = createPluginSkillBashTool(agentDir, cwdB);
	expect(bashTool).toBeDefined();
	const probeCode = [
		'const c = require("node:crypto"), v = process.env.OPENALEX_API_KEY || "";',
		'console.log("HASH=" + c.createHash("sha256").update(v).digest("hex") + " LEN=" + v.length + " ECHO=" + v);',
	].join(" ");
	const execRes = await (
		bashTool as unknown as {
			execute: (
				id: string,
				input: { command: string },
			) => Promise<{ content: Array<{ type: string; text?: string }>; details?: unknown }>;
		}
	).execute("tc-gate3-bash", { command: `"${process.execPath}" -e '${probeCode}'` });
	const rawText = execRes.content.map((part) => part.text ?? "").join("\n");
	const expected = `HASH=${createHash("sha256").update(oaSecret).digest("hex")} LEN=${oaSecret.length}`;
	expect(rawText).toContain(expected);
	expect(rawText).toContain(`ECHO=${oaSecret}`);
	const redactedJson = JSON.stringify(
		runToolResultRedactor(agentDir, cwdB, {
			toolName: "bash",
			content: execRes.content,
			details: execRes.details,
		}),
	);
	expect(redactedJson).toContain(expected);
	expect(redactedJson).not.toContain(oaSecret);
	expect(redactor.redactString(rawText)).not.toContain(oaSecret);
}

async function verifyToolUniverseMultiGrant(
	sandbox: Awaited<ReturnType<typeof setupSecuritySandbox>>,
	accts: { oaId: string; ncbiId: string; oaSecret: string; ncbiSecret: string },
	onTestFinished: OnTestFinished,
) {
	const { pool, captured } = makeCapturingMcpPool();
	const runtime = wirePluginSecurityRuntime({
		accountStore: sandbox.deps.accountStore,
		grantService: sandbox.deps.grantService,
		pool,
		agentDir: sandbox.agentDir,
		registry: sandbox.registry,
		redactor: sandbox.redactor,
	});
	onTestFinished(() => runtime.dispose());
	await runtime.ready;
	const entry: McpServerEntry = {
		name: "tooluniverse",
		scope: "global",
		source: "mcp.json",
		config: { command: "uvx", args: ["tooluniverse-mcp"], env: { PATH: "/usr/bin" } },
	};
	pool.factoryForScope("gate3-unauth")(entry, sandbox.cwdB, undefined);
	expect(captured[0]?.config && "env" in captured[0].config ? captured[0].config.env : undefined).toEqual({
		PATH: "/usr/bin",
	});
	await grantEnv(sandbox.deps.grantService, accts.oaId, "openalex", "tooluniverse");
	await grantEnv(sandbox.deps.grantService, accts.ncbiId, "ncbi", "tooluniverse");
	await runtime.warmAllActiveAccounts();
	pool.factoryForScope("gate3-auth")(entry, sandbox.cwdB, undefined);
	expect(captured[1]?.config && "env" in captured[1].config ? captured[1].config.env : undefined).toEqual({
		PATH: "/usr/bin",
		OPENALEX_API_KEY: accts.oaSecret,
		NCBI_API_KEY: accts.ncbiSecret,
	});
	const scrubbed = runtime.redactor.redactString(`oa=${accts.oaSecret} ncbi=${accts.ncbiSecret}`);
	expect(scrubbed).not.toContain(accts.oaSecret);
	expect(scrubbed).not.toContain(accts.ncbiSecret);
}

it.for(["main", "bot", "bot-exec"] as const)(
	"gate 1 (%s): loads all 12 bundled packages via real ProjectResourceLoader with 0 errors and exact slide tools",
	async (mode, { onTestFinished }) => {
		const { agentDir, cwdA } = await makeTempSandbox(`drone-real-pi-gate1-${mode}-`, onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		const bundled = readBundledExtensions([WORKSPACE_MODULES, EXT_MODULES]);
		expect(bundled.map((pkg) => pkg.name)).toEqual(BUNDLED_EXTENSIONS.map((pkg) => pkg.name));
		const extensionPaths = bundledExtensionPaths(bundled, mode);
		expect(extensionPaths.length).toBeGreaterThan(0);
		const loader = new ProjectResourceLoader({
			trustStore: Object.assign(Object.create(null), { get: () => true }),
			ask: async () => undefined,
			canAsk: () => false,
			buildExtensions: () => [],
			projectTrust: false,
			desktopIntegration: {
				appendSystemPrompt: [],
				additionalSkillPaths: [],
				additionalExtensionPaths: extensionPaths,
			},
		});
		const { resourceLoader } = await loader.load(cwdA, { askTrust: false });
		const extResult = resourceLoader.getExtensions();
		expect(extResult.errors).toEqual([]);
		expect(extResult.extensions.length).toBeGreaterThanOrEqual(extensionPaths.length);
		const toolNames = extResult.extensions.flatMap((ext) => [...ext.tools.keys()]);
		expect(toolNames.filter((name) => name === "slide_inspect")).toHaveLength(1);
		expect(toolNames.filter((name) => name === "slide_edit")).toHaveLength(mode === "main" ? 1 : 0);
	},
);

it("gate 2a: PluginInstallTransactionManager.install projects builtin:literature SKILL.md with managed notice into real Pi DefaultResourceLoader", async ({
	onTestFinished,
}) => {
	const { manifest, files } = literatureManifestAndFiles();
	const sandbox = await makeTempSandbox("drone-real-pi-gate2-tx-", onTestFinished);
	await new PluginInstallTransactionManager(sandbox.agentDir).install({
		manifest,
		files,
		scope: "global",
		expectedPreviewDigest: computePreviewDigest({ manifest, files, scope: "global" }),
	});
	const skillPath = join(sandbox.agentDir, "skills", "literature_search_openalex", "SKILL.md");
	expect(await readFile(skillPath, "utf8")).toContain(MANAGED_NOTICE_MARKER);
	const loader = createRealLoader(sandbox.cwdA, sandbox.agentDir);
	await loader.reload();
	expect(loader.getSkills().skills.find((s) => s.filePath === skillPath)?.name).toBe(
		"literature-search-openalex",
	);
});

it("gate 2b: plugins.ts install and toggle trigger reloadMcpSessions and live-update real Pi DefaultResourceLoader.getSkills()", async ({
	onTestFinished,
}) => {
	const { root, agentDir, cwdA } = await makeTempSandbox("drone-real-pi-gate2-rpc-", onTestFinished);
	await seedLiteratureCacheFixture(agentDir);
	const resourceLoader = createRealLoader(cwdA, agentDir);
	await resourceLoader.reload();
	const skillPath = join(agentDir, "skills", "literature_search_openalex", "SKILL.md");
	expect(resourceLoader.getSkills().skills.some((s) => s.filePath === skillPath)).toBe(false);
	const reloadCalls: Array<string | undefined> = [];
	const ctx: NshHostContext = {
		backend: {
			projectTrust: { read: () => ({ trusted: true }) } as never,
			sessions: {
				invalidateSlashCommandCache: noop,
				reloadMcpSessions: async (targetCwd?: string) => {
					reloadCalls.push(targetCwd);
					await resourceLoader.reload();
					return { reloaded: 1, deferred: 0, failed: [] };
				},
			} as never,
		},
		agentDir,
		defaultCwd: cwdA,
		workspaceRoots: new Set([root]),
		emitEvent: noop,
	};
	const handlers = createPluginHandlers(ctx);
	const preview = (await handlers["plugins.preview"]?.({ source: "literature" })) as PluginPreviewResult;
	const installed = (await handlers["plugins.install"]?.({
		source: "literature",
		previewDigest: preview.previewDigest,
	})) as PluginsInstallResult;
	expect(installed.ok).toBe(true);
	expect(reloadCalls).toHaveLength(1);
	expect(await readFile(skillPath, "utf8")).toContain(MANAGED_NOTICE_MARKER);
	expect(resourceLoader.getSkills().skills.find((s) => s.filePath === skillPath)?.name).toBe(
		"literature-search-openalex",
	);
	await expect(
		handlers["plugins.toggle"]?.({ installId: installed.installId, enabled: false }),
	).resolves.toMatchObject({ ok: true });
	expect(reloadCalls).toHaveLength(2);
	expect(resourceLoader.getSkills().skills.some((s) => s.filePath === skillPath)).toBe(false);
	await expect(
		handlers["plugins.toggle"]?.({ installId: installed.installId, enabled: true }),
	).resolves.toMatchObject({ ok: true });
	expect(reloadCalls).toHaveLength(3);
	expect(resourceLoader.getSkills().skills.some((s) => s.filePath === skillPath)).toBe(true);
});

it("gate 3a: injects OPENALEX_API_KEY & NCBI_API_KEY across prompt hint, real bash subprocess with SecretRedactor, and multi-grant tooluniverse MCP", async ({
	onTestFinished,
}) => {
	const [oaSecret, ncbiSecret] = ["oa_real_pi_gate3_secret_884422", "ncbi_real_pi_gate3_secret_663311"];
	const sandbox = await setupSecuritySandbox("drone-real-pi-gate3-", onTestFinished);
	const oaAcct = await saveApiKey(sandbox.deps.accountStore, "openalex", oaSecret);
	const ncbiAcct = await saveApiKey(sandbox.deps.accountStore, "ncbi", ncbiSecret);
	await grantEnv(sandbox.deps.grantService, oaAcct.account.accountId, "openalex", "builtin:literature");
	await grantEnv(sandbox.deps.grantService, ncbiAcct.account.accountId, "ncbi", "builtin:literature");
	const activeKeysB = collectActiveManagedEnvKeys(sandbox.agentDir, sandbox.cwdB);
	expect(activeKeysB).toEqual(["NCBI_API_KEY", "OPENALEX_API_KEY"]);
	const sectionB = buildManagedCredentialsSection(activeKeysB);
	expect(sectionB).toContain("OPENALEX_API_KEY");
	expect(sectionB).not.toContain(oaSecret);
	expect(sectionB).not.toContain(ncbiSecret);
	await verifyRealBashSecret(sandbox.agentDir, sandbox.cwdB, oaSecret, sandbox.redactor);
	await verifyToolUniverseMultiGrant(
		sandbox,
		{ oaId: oaAcct.account.accountId, ncbiId: ncbiAcct.account.accountId, oaSecret, ncbiSecret },
		onTestFinished,
	);
});

it("gate 3b: isolates single-project cwdA grant so cwdB collects ['openalex'] with 0 secret and 0 cwdA path leak", async ({
	onTestFinished,
}) => {
	const oaSecret = "oa_real_pi_gate3_isolated_771122";
	const iso = await setupSecuritySandbox("drone-real-pi-gate3-iso-", onTestFinished);
	const oaAcct = await saveApiKey(iso.deps.accountStore, "openalex", oaSecret);
	await grantEnv(iso.deps.grantService, oaAcct.account.accountId, "openalex", "builtin:literature", iso.cwdA);
	expect(collectActiveManagedEnvKeys(iso.agentDir, iso.cwdB)).toEqual([]);
	expect(collectOtherProjectProviders(iso.agentDir, iso.cwdB)).toEqual(["openalex"]);
	const sections: Record<string, string> = {};
	applyManagedEnvHintSection({ systemPromptOptions: { sections } }, iso.agentDir, iso.cwdB);
	const hintText = sections[MANAGED_ENV_HINT_SECTION] ?? "";
	expect(hintText).toContain("`openalex`");
	expect(hintText).not.toContain(oaSecret);
	expect(hintText).not.toContain(iso.cwdA);
	expect(hintText).not.toContain("confidential-proj-alpha-913");
});
