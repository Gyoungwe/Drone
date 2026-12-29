import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	AGENTS_DIRS_EVENT,
	HARNESS_AGENTS_DIR,
	registerCandidateAdopt,
	registerHarnessAgentsDir,
} from "./bots/index.ts";
import { registerCapabilityAcquire } from "./capability-acquire/index.ts";
import { registerChannelExtension } from "./channel/index.ts";
import { registerCloudflareAsk } from "./cloudflare/index.ts";
import { registerCompactionGuard } from "./compaction/index.ts";
import { registerCustomOverride } from "./custom-override/index.ts";
import { registerDeliverFiles } from "./deliver-files/index.ts";
import { registerEvapExtension } from "./evaporation/index.ts";
import {
	registerBiosafetyRefusalDetector,
	registerCostCircuitBreaker,
	registerGuardExtension,
	registerMcpVisionEvaporation,
	registerPlanGate,
	registerSkillMcpScanner,
	registerVisionBudgetGuard,
} from "./guards/index.ts";
import { registerPermissions } from "./permissions/extension.ts";
import { registerPromptExtension } from "./prompt/index.ts";
import { registerRecallTool } from "./recall/index.ts";
import { registerRouter } from "./router/extension.ts";
import { registerMemoryRecallProvider } from "./router/recall-memory-provider.ts";
import { registerSlidesEditTool } from "./slides/index.ts";
import { registerTurnContext } from "./turn-context/index.ts";
import { resolvePackageHarnessUnits } from "./units.ts";

const ENTRY_GUARD_KEY = Symbol.for("@gyoungwe/drone-harness/entry-guards@1");
const PERM_PROBE_CHANNEL = "@gyoungwe/drone-harness:perm-guard/v1";

interface HarnessEntryGuards {
	readonly agentsDirPis: WeakSet<object>;
	readonly permissionsPis: WeakSet<object>;
	readonly mainPermissionsPis?: WeakSet<object>;
	readonly permissionsTokens: WeakSet<object>;
}

const mainPermissionsFallback = new WeakSet<object>();

function getEntryGuards(): HarnessEntryGuards {
	const g = globalThis as Record<PropertyKey, unknown>;
	const existing = g[ENTRY_GUARD_KEY] as HarnessEntryGuards | undefined;
	if (existing) return existing;
	const created: HarnessEntryGuards = {
		agentsDirPis: new WeakSet<object>(),
		permissionsPis: new WeakSet<object>(),
		mainPermissionsPis: new WeakSet<object>(),
		permissionsTokens: new WeakSet<object>(),
	};
	Object.defineProperty(g, ENTRY_GUARD_KEY, { value: created, configurable: false, enumerable: false });
	return created;
}

function ensureHarnessAgentsDir(pi: ExtensionAPI): void {
	const guards = getEntryGuards();
	if (guards.agentsDirPis.has(pi)) return;
	let registered = false;
	pi.events?.emit(AGENTS_DIRS_EVENT, {
		v: 1,
		reply: (res: unknown) => {
			if (
				res &&
				typeof res === "object" &&
				Array.isArray((res as { dirs?: unknown }).dirs) &&
				(res as { dirs: unknown[] }).dirs.includes(HARNESS_AGENTS_DIR)
			) {
				registered = true;
			}
		},
	});
	guards.agentsDirPis.add(pi);
	if (!registered) registerHarnessAgentsDir(pi);
}

function ensureMainPermissions(pi: ExtensionAPI): void {
	const guards = getEntryGuards();
	const mainPis = guards.mainPermissionsPis ?? mainPermissionsFallback;
	if (mainPis.has(pi)) return;
	mainPis.add(pi);
	guards.permissionsPis.add(pi);
	const token = {};
	guards.permissionsTokens.add(token);
	pi.events?.emit(PERM_PROBE_CHANNEL, { mainActive: token });
	registerPermissions(pi);
	pi.events?.on(PERM_PROBE_CHANNEL, (raw) => {
		if (raw && typeof raw === "object" && typeof (raw as { claim?: unknown }).claim === "function") {
			(raw as { claim: (t: object) => void }).claim(token);
		}
	});
}

function resolveDefaultGlobalMemoryDir(): string {
	const override = process.env.PI_CORE_GLOBAL_MEMORY_DIR?.trim();
	if (override) return override;
	const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
	return join(agentDir, "pi-core", "memory");
}

/** Pi package entry: `pi install <path-to-packages/harness>` loads this with default options. */
export default function droneHarness(pi: ExtensionAPI): void {
	const { units } = resolvePackageHarnessUnits();
	if (units.router || units.context || units.evap) registerCustomOverride(pi);
	if (units.router) {
		registerRouter(pi);
		registerMemoryRecallProvider(pi, { globalMemoryDir: resolveDefaultGlobalMemoryDir() });
		registerSlidesEditTool(pi);
	}
	if (units.context) {
		registerPromptExtension(pi, { familyPrompt: units.familyPrompt });
		registerTurnContext(pi);
		registerCompactionGuard(pi);
	}
	if (units.guard) {
		registerGuardExtension(pi);
		registerPlanGate(pi);
		registerCostCircuitBreaker(pi);
		registerBiosafetyRefusalDetector(pi);
		registerSkillMcpScanner(pi);
		registerVisionBudgetGuard(pi);
		registerMcpVisionEvaporation(pi);
	}
	if (units.deliverFiles) registerDeliverFiles(pi);
	if (units.capabilityAcquire) registerCapabilityAcquire(pi);
	if (units.recall) registerRecallTool(pi);
	if (units.cloudflare) registerCloudflareAsk(pi);
	if (units.channel) registerChannelExtension(pi);
	if (units.evap) registerEvapExtension(pi);
	ensureHarnessAgentsDir(pi);
	registerCandidateAdopt(pi);
	// Security invariant: permissions guard is always registered and never disabled via DRONE_HARNESS_DISABLE.
	ensureMainPermissions(pi);
}
