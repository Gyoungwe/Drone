import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { isBlockedEnvKey } from "../nsh-host/handlers/settings-guards";
import { GrantService } from "./grant-service";
import { canonicalizeProviderId, getTrustedProvider } from "./provider-registry";
import { PluginRegistryStore } from "./registry";
import { ISOLATED_SCIENCE_SKILLS } from "./science-packs";
import { isHijackEnvKey } from "./secret-injector";
import {
	getHostPluginSecurityContext,
	type HostPluginSecurityContext,
	isPluginEnabledInProject,
} from "./session-skill-env";
import type { SafeSourceFile } from "./source-tree";

/** Skills quarantined and replaced by Drone's host-managed credential store (never projected, even on local AG imports). */
export const ISOLATED_CREDENTIAL_SKILL_IDS: ReadonlySet<string> = new Set(
	Object.entries(ISOLATED_SCIENCE_SKILLS)
		.filter(([, meta]) => meta.reason === "isolated_host_account_wizard")
		.map(([id]) => id.toLowerCase()),
);

export function isIsolatedCredentialSkill(skillId: string): boolean {
	const clean = skillId
		.trim()
		.toLowerCase()
		.replaceAll("\\", "/")
		.replaceAll(/^\/+|\/+$/gu, "");
	if (!clean) return false;
	return clean.split("/").some((seg) => {
		const norm = seg.replaceAll("-", "_");
		return ISOLATED_CREDENTIAL_SKILL_IDS.has(norm) || /^_*credentials_*$/u.test(norm);
	});
}

const DRONE_CREDENTIALS_NOTICE_MARKER = "<!-- drone-host-managed-credentials -->";
const LEGACY_CREDENTIALS_HINT_RE =
	/~\/\.env|\$HOME\\\.env|`?credentials`?\s+skill\b|safe\s+credentials\s+protocol|`?\.env`?\s+file\b|via\s+`?credentials`?\b/iu;
const FRONTMATTER_PREFIX_RE = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n?/u;
const SKILL_MD_PATH_RE = /(?:^|\/)SKILL\.md$/u;
const DRONE_CREDENTIALS_NOTICE = [
	DRONE_CREDENTIALS_NOTICE_MARKER,
	"> **Drone Host-Managed Credentials:** API keys configured in Drone Plugin Accounts are automatically injected into `bash` child processes as environment variables. Do **NOT** look for the quarantined `credentials` skill, do **NOT** read or edit `~/.env`, and do **NOT** ask the user to paste plaintext keys. Run this skill's CLI scripts directly.",
	"",
].join("\n");

/** Prepends a Drone host-managed credentials notice to any projected skill `SKILL.md` referencing `~/.env` or the quarantined `credentials` skill. */
export function withManagedCredentialsNotice(skillId: string, file: SafeSourceFile): SafeSourceFile {
	if (!skillId.trim() || !SKILL_MD_PATH_RE.test(file.relativePath)) return file;
	const text = file.content.toString("utf8");
	if (text.includes(DRONE_CREDENTIALS_NOTICE_MARKER) || !LEGACY_CREDENTIALS_HINT_RE.test(text)) {
		return file;
	}
	const fm = FRONTMATTER_PREFIX_RE.exec(text);
	const updated = fm
		? `${fm[0]}\n${DRONE_CREDENTIALS_NOTICE}\n${text.slice(fm[0].length)}`
		: `${DRONE_CREDENTIALS_NOTICE}\n${text}`;
	const buf = Buffer.from(updated, "utf8");
	return {
		...file,
		content: buf,
		sizeBytes: buf.byteLength,
		sha256: createHash("sha256").update(buf).digest("hex"),
	};
}

export const MANAGED_ENV_HINT_SECTION = "drone-managed-credentials";
const SAFE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const knownAccountProvidersByAgentDir = new Map<string, ReadonlySet<string>>();

export type ManagedEnvHintOverrideCtx = Partial<
	Pick<HostPluginSecurityContext, "grantService" | "registry">
> & {
	readonly accountProviders?: readonly string[];
};

/** Records non-secret trusted provider names present in `AccountStore` for `agentDir`. */
export function recordKnownAccountProviders(agentDir: string, providers: Iterable<string>): void {
	const trusted = new Set<string>();
	for (const raw of providers) {
		if (typeof raw !== "string") continue;
		const canonical = canonicalizeProviderId(raw);
		if (getTrustedProvider(canonical)) trusted.add(canonical);
	}
	knownAccountProvidersByAgentDir.set(resolve(agentDir), trusted);
}

/** Clears cached non-secret provider names for `agentDir`. */
export function clearKnownAccountProviders(agentDir: string): void {
	knownAccountProvidersByAgentDir.delete(resolve(agentDir));
}

function collectActivePluginProviders(
	grantService: HostPluginSecurityContext["grantService"],
	registry: PluginRegistryStore,
	cwd: string,
): { readonly envKeys: Set<string>; readonly providers: Set<string> } {
	const envKeys = new Set<string>();
	const providers = new Set<string>();
	let grants: ReturnType<HostPluginSecurityContext["grantService"]["listGrants"]>["grants"];
	try {
		grants = grantService.listGrants({ projectCwd: cwd }).grants;
	} catch {
		return { envKeys, providers };
	}
	for (const g of grants) {
		if (!g || typeof g !== "object") continue;
		if (g.consumerKind !== "plugin" || g.status !== "active") continue;
		if (typeof g.consumerId !== "string" || typeof g.provider !== "string") continue;
		try {
			if (!isPluginEnabledInProject(registry, g.consumerId, cwd)) continue;
		} catch {
			continue;
		}
		const canonicalProvider = canonicalizeProviderId(g.provider);
		let active: ReturnType<HostPluginSecurityContext["grantService"]["findActiveGrant"]>;
		try {
			active = grantService.findActiveGrant({
				consumerKind: "plugin",
				consumerId: g.consumerId,
				provider: canonicalProvider,
				projectCwd: cwd,
			});
		} catch {
			continue;
		}
		if (!active) continue;
		providers.add(canonicalProvider);
		if ((g.delivery === "env" || g.delivery === "email_param") && Array.isArray(active.envKeys)) {
			for (const envKey of active.envKeys) {
				if (typeof envKey !== "string") continue;
				const trimmed = envKey.trim();
				if (!SAFE_ENV_KEY_RE.test(trimmed) || isHijackEnvKey(trimmed) || isBlockedEnvKey(trimmed)) continue;
				envKeys.add(trimmed);
			}
		}
	}
	return { envKeys, providers };
}

/**
 * Collects active, non-secret environment variable NAMES granted for `cwd`.
 * Never reads or resolves secret values from AccountStore.
 */
export function collectActiveManagedEnvKeys(
	agentDir: string,
	cwd: string,
	overrideCtx?: ManagedEnvHintOverrideCtx,
): string[] {
	const base = getHostPluginSecurityContext(agentDir);
	const grantService = overrideCtx?.grantService ?? base?.grantService;
	if (!grantService) return [];
	const registry = overrideCtx?.registry ?? base?.registry ?? new PluginRegistryStore(agentDir);
	return [...collectActivePluginProviders(grantService, registry, cwd).envKeys].sort();
}

/**
 * Collects trusted provider names that have an active grant or configured account in `agentDir`,
 * but are NOT currently active for `cwd`. Strictly returns provider IDs only: zero secrets,
 * zero account tokens, and zero other-project paths.
 */
export function collectOtherProjectProviders(
	agentDir: string,
	cwd: string,
	overrideCtx?: ManagedEnvHintOverrideCtx,
): string[] {
	const base = getHostPluginSecurityContext(agentDir);
	const grantService = overrideCtx?.grantService ?? base?.grantService ?? new GrantService(agentDir);
	const registry = overrideCtx?.registry ?? base?.registry ?? new PluginRegistryStore(agentDir);
	let allGrants: ReturnType<HostPluginSecurityContext["grantService"]["listGrants"]>["grants"];
	try {
		allGrants = grantService.listGrants().grants;
	} catch {
		return [];
	}
	const { providers: activeInCwd } = collectActivePluginProviders(grantService, registry, cwd);
	const candidates = new Set<string>();
	for (const g of allGrants) {
		if (!g || typeof g !== "object" || g.status !== "active" || typeof g.provider !== "string") continue;
		const canonical = canonicalizeProviderId(g.provider);
		if (getTrustedProvider(canonical)) candidates.add(canonical);
	}
	for (const raw of overrideCtx?.accountProviders ??
		knownAccountProvidersByAgentDir.get(resolve(agentDir)) ??
		[]) {
		if (typeof raw !== "string") continue;
		const canonical = canonicalizeProviderId(raw);
		if (getTrustedProvider(canonical)) candidates.add(canonical);
	}
	for (const active of activeInCwd) candidates.delete(active);
	return [...candidates].sort();
}

/**
 * Formats a concise, zero-secret system prompt section exposing ONLY managed env variable NAMES
 * and (when applicable) trusted provider IDs configured in Drone's account library for other projects/MCPs.
 */
export function buildManagedCredentialsSection(
	envKeys: readonly string[],
	otherProjectProviders: readonly string[] = [],
): string {
	const safeKeys = envKeys.filter((k) => SAFE_ENV_KEY_RE.test(k));
	const safeProviders = [...new Set(otherProjectProviders.map((p) => canonicalizeProviderId(p)))]
		.filter((p) => Boolean(getTrustedProvider(p)))
		.sort();
	if (safeKeys.length === 0 && safeProviders.length === 0) return "";
	const lines: string[] = ["[Drone Host Managed Credentials]"];
	if (safeKeys.length > 0) {
		const names = safeKeys.map((k) => `\`${k}\``).join(", ");
		lines.push(
			`Active environment variables in this workspace: ${names} (automatically injected into \`bash\` subprocesses by Drone host).`,
		);
	}
	if (safeProviders.length > 0) {
		const providers = safeProviders.map((p) => `\`${p}\``).join(", ");
		lines.push(
			`Configured in Drone account library but not yet granted to this workspace or third-party MCPs: ${providers}. If needed, guide the user through Drone's managed authorization flow to grant access—do NOT ask for plaintext API keys and do NOT tell the user to edit \`~/.env\`.`,
		);
	}
	lines.push(
		"Do NOT read or edit `~/.env`, do NOT ask the user for plaintext API keys, and do NOT print raw secret values (they are auto-redacted). Call the skill CLI scripts directly.",
	);
	return lines.join("\n");
}

export function formatManagedEnvHint(
	envKeys: readonly string[],
	otherProjectProviders: readonly string[] = [],
): string {
	return buildManagedCredentialsSection(envKeys, otherProjectProviders);
}

function promptOptionsOf(event: unknown):
	| {
			readonly sections: Record<string, string>;
			readonly bashExcluded: boolean;
	  }
	| undefined {
	if (!event || typeof event !== "object") return undefined;
	const opts = (event as { systemPromptOptions?: unknown }).systemPromptOptions;
	if (!opts || typeof opts !== "object") return undefined;
	const rawSections = (opts as { sections?: unknown }).sections;
	if (!rawSections || typeof rawSections !== "object" || Array.isArray(rawSections)) return undefined;
	const selectedTools = (opts as { selectedTools?: unknown }).selectedTools;
	const bashExcluded =
		Array.isArray(selectedTools) &&
		!selectedTools.some(
			(t) =>
				typeof t === "string" &&
				(t === "bash" || t === "+bash" || t.startsWith("bash:") || t.startsWith("+bash:")),
		);
	return { sections: rawSections as Record<string, string>, bashExcluded };
}

/**
 * Injects or clears `event.systemPromptOptions.sections["drone-managed-credentials"]`
 * at `before_agent_start` without mutating the Prompt Cache prefix or exposing any secret values.
 */
export function applyManagedEnvHintSection(
	event: unknown,
	agentDir: string | undefined,
	cwd: string,
	overrideCtx?: ManagedEnvHintOverrideCtx,
): void {
	const promptOpts = promptOptionsOf(event);
	if (!promptOpts) return;
	const { sections, bashExcluded } = promptOpts;
	if (!agentDir || bashExcluded) {
		delete sections[MANAGED_ENV_HINT_SECTION];
		return;
	}
	const envKeys = collectActiveManagedEnvKeys(agentDir, cwd, overrideCtx);
	const otherProjectProviders = collectOtherProjectProviders(agentDir, cwd, overrideCtx);
	const section = buildManagedCredentialsSection(envKeys, otherProjectProviders);
	if (section) {
		sections[MANAGED_ENV_HINT_SECTION] = section;
	} else {
		delete sections[MANAGED_ENV_HINT_SECTION];
	}
}
