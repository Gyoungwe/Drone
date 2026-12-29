import { canonicalizeProviderId } from "../plugins/provider-registry";
import { PluginRegistryStore } from "../plugins/registry";
import { getHostPluginSecurityContext, isPluginEnabledInProject } from "../plugins/session-skill-env";
import type { HostCredentialVault } from "./credential-vault";
import type { EventBus } from "./host-events";

/** Brands the extensions export; `Symbol.for` makes them the same symbol without importing the package. */
export const KNOWLEDGE_CREDENTIAL_BRAND = Symbol.for("@gyoungwe/pi-knowledge/credential@1");
export const RESEARCH_CREDENTIAL_BRAND = Symbol.for("@gyoungwe/pi-research/credential@1");

const RESEARCH_PLUGIN_SERVICES = new Set(["openalex", "ncbi", "semantic-scholar"]);

type Payload = Record<string, unknown>;
const isPayload = (value: unknown): value is Payload =>
	value !== null && typeof value === "object" && (value as Payload).v === 1;
const replyOf = (payload: Payload) =>
	typeof payload.reply === "function" ? (payload.reply as (value: unknown) => void) : undefined;

async function resolveResearchPluginCredential(
	agentDir: string | undefined,
	cwd: string,
	rawService: string,
): Promise<Record<string | symbol, unknown> | null> {
	if (!agentDir) return null;
	const securityCtx = getHostPluginSecurityContext(agentDir);
	if (!securityCtx) return null;
	const provider = canonicalizeProviderId(rawService);
	const registry = securityCtx.registry ?? new PluginRegistryStore(agentDir);
	const { grants } = securityCtx.grantService.listGrants({ provider, projectCwd: cwd });
	for (const candidate of grants) {
		if (candidate.status !== "active") continue;
		if (
			candidate.consumerKind === "plugin" &&
			!isPluginEnabledInProject(registry, candidate.consumerId, cwd)
		) {
			continue;
		}
		const active = securityCtx.grantService.findActiveGrant({
			consumerKind: candidate.consumerKind,
			consumerId: candidate.consumerId,
			provider,
			projectCwd: cwd,
		});
		if (!active) continue;
		const resolved = await securityCtx.accountStore.resolveSecret(active.accountId);
		const apiKey = resolved?.secret.apiKey ?? resolved?.secret.accessToken;
		if (!apiKey) continue;
		securityCtx.redactor.register(apiKey, `pi-research:${provider}:${active.grantId}`);
		return {
			[RESEARCH_CREDENTIAL_BRAND]: true,
			v: 1,
			service: provider,
			apiKey,
		};
	}
	return null;
}

export function credentialListeners(
	bus: EventBus,
	deps: {
		readonly credentials?: Pick<HostCredentialVault, "webdav" | "zotero">;
		readonly agentDir?: string;
	},
	sessionCwd: string,
): (() => void)[] {
	const vault = deps.credentials;
	const offs: (() => void)[] = [];
	if (vault) {
		offs.push(
			bus.on("pi-knowledge:credential", (raw) => {
				if (!isPayload(raw) || raw.kind !== "webdav" || typeof raw.endpoint !== "string") return;
				replyOf(raw)?.(
					vault
						.webdav(raw.endpoint)
						.then((found) => (found ? { [KNOWLEDGE_CREDENTIAL_BRAND]: true, v: 1, ...found } : null))
						.catch(() => null),
				);
			}),
		);
	}
	offs.push(
		bus.on("pi-research:credential", (raw) => {
			if (!isPayload(raw) || typeof raw.service !== "string") return;
			if (raw.service === "zotero") {
				if (!vault) return;
				replyOf(raw)?.(
					vault
						.zotero()
						.then((found) => (found ? { [RESEARCH_CREDENTIAL_BRAND]: true, v: 1, ...found } : null))
						.catch(() => null),
				);
				return;
			}
			if (RESEARCH_PLUGIN_SERVICES.has(raw.service)) {
				replyOf(raw)?.(
					resolveResearchPluginCredential(deps.agentDir, sessionCwd, raw.service).catch(() => null),
				);
			}
		}),
	);
	return offs;
}
