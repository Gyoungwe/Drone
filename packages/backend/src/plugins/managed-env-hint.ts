import { createHash } from "node:crypto";
import { isBlockedEnvKey } from "../nsh-host/handlers/settings-guards";
import { canonicalizeProviderId } from "./provider-registry";
import { PluginRegistryStore } from "./registry";
import { SCIENCE_PACKS } from "./science-packs";
import { isHijackEnvKey } from "./secret-injector";
import {
	getHostPluginSecurityContext,
	type HostPluginSecurityContext,
	isPluginEnabledInProject,
} from "./session-skill-env";
import type { SafeSourceFile } from "./source-tree";

const BUILTIN_SCIENCE_SKILL_IDS = new Set(SCIENCE_PACKS.flatMap((pack) => pack.skills));
const DRONE_CREDENTIALS_NOTICE_MARKER = "<!-- drone-host-managed-credentials -->";
const LEGACY_CREDENTIALS_HINT_RE =
	/~\/\.env|\bcredentials\s+skill\b|safe\s+credentials\s+protocol|\b\.env\s+file\b/iu;
const FRONTMATTER_PREFIX_RE = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n?/u;
const DRONE_CREDENTIALS_NOTICE = [
	DRONE_CREDENTIALS_NOTICE_MARKER,
	"> **Drone Host-Managed Credentials:** API keys configured in Drone Plugin Accounts are automatically injected into `bash` child processes as environment variables. Do **NOT** look for the quarantined `credentials` skill, do **NOT** read or edit `~/.env`, and do **NOT** ask the user to paste plaintext keys. Run this skill's CLI scripts directly.",
	"",
].join("\n");

/** Prepends a Drone host-managed credentials notice to projected builtin science `SKILL.md` files referencing `~/.env` or the quarantined `credentials` skill. */
export function withManagedCredentialsNotice(skillId: string, file: SafeSourceFile): SafeSourceFile {
	if (!BUILTIN_SCIENCE_SKILL_IDS.has(skillId) || file.relativePath !== "SKILL.md") return file;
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

/**
 * Collects active, non-secret environment variable NAMES granted for `cwd`.
 * Never reads or resolves secret values from AccountStore.
 */
export function collectActiveManagedEnvKeys(
	agentDir: string,
	cwd: string,
	overrideCtx?: Partial<Pick<HostPluginSecurityContext, "grantService" | "registry">>,
): string[] {
	const base = getHostPluginSecurityContext(agentDir);
	const grantService = overrideCtx?.grantService ?? base?.grantService;
	if (!grantService) return [];
	const registry = overrideCtx?.registry ?? base?.registry ?? new PluginRegistryStore(agentDir);
	const { grants } = grantService.listGrants({ projectCwd: cwd });
	const keys = new Set<string>();
	for (const g of grants) {
		if (g.consumerKind !== "plugin" || g.status !== "active") continue;
		if (g.delivery !== "env" && g.delivery !== "email_param") continue;
		if (!isPluginEnabledInProject(registry, g.consumerId, cwd)) continue;
		const active = grantService.findActiveGrant({
			consumerKind: "plugin",
			consumerId: g.consumerId,
			provider: canonicalizeProviderId(g.provider),
			projectCwd: cwd,
		});
		if (!active) continue;
		for (const envKey of active.envKeys) {
			const trimmed = envKey.trim();
			if (!trimmed || isHijackEnvKey(trimmed) || isBlockedEnvKey(trimmed)) continue;
			keys.add(trimmed);
		}
	}
	return [...keys].sort();
}

/**
 * Formats a concise, zero-secret system prompt section exposing ONLY managed env variable NAMES.
 */
export function formatManagedEnvHint(envKeys: readonly string[]): string {
	if (envKeys.length === 0) return "";
	const names = envKeys.map((k) => `\`${k}\``).join(", ");
	return [
		"[Drone Host Managed Credentials]",
		`Active environment variables in this workspace: ${names} (automatically injected into \`bash\` subprocesses by Drone host).`,
		"Do NOT read or edit `~/.env`, do NOT ask the user for plaintext API keys, and do NOT print raw secret values (they are auto-redacted). Call the skill CLI scripts directly.",
	].join("\n");
}

function promptSectionsOf(event: unknown): Record<string, string> | undefined {
	if (!event || typeof event !== "object") return undefined;
	const opts = (event as { systemPromptOptions?: unknown }).systemPromptOptions;
	if (!opts || typeof opts !== "object") return undefined;
	const sections = (opts as { sections?: unknown }).sections;
	return sections && typeof sections === "object" && !Array.isArray(sections)
		? (sections as Record<string, string>)
		: undefined;
}

/**
 * Injects or clears `event.systemPromptOptions.sections["drone-managed-credentials"]`
 * at `before_agent_start` without mutating the Prompt Cache prefix or exposing any secret values.
 */
export function applyManagedEnvHintSection(
	event: unknown,
	agentDir: string | undefined,
	cwd: string,
	overrideCtx?: Partial<Pick<HostPluginSecurityContext, "grantService" | "registry">>,
): void {
	const sections = promptSectionsOf(event);
	if (!sections) return;
	if (!agentDir) {
		delete sections[MANAGED_ENV_HINT_SECTION];
		return;
	}
	const envKeys = collectActiveManagedEnvKeys(agentDir, cwd, overrideCtx);
	if (envKeys.length > 0) {
		sections[MANAGED_ENV_HINT_SECTION] = formatManagedEnvHint(envKeys);
	} else {
		delete sections[MANAGED_ENV_HINT_SECTION];
	}
}
