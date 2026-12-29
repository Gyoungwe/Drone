import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type {
	AccountSummaryDto,
	GrantSummaryDto,
	PluginAccountStatus,
	PluginAvailabilityDto,
	PluginDetailDto,
	PluginHealthStatus,
	PluginInstalledSummaryDto,
	PluginLocalizedText,
	PluginPermissionRuleDto,
	PluginPreviewResult,
	PluginScope,
	PluginSourceKind,
	PluginUiViewDto,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { atomicWriteFileSync } from "../atomic-write";
import { safeJsonParse } from "../nsh-host/handlers/skills-fetch";
import { NshHostError } from "../nsh-host/types";
import { toPackMcpDtos } from "./command-index";
import { type ComponentOwnersTable, getComponentOwnerCount, makeComponentKey } from "./component-owners";
import type { DronePluginManifest } from "./manifest";
import type { SciencePackDefinition } from "./science-packs";
import { getScienceSkillLabel, readSkillMetadataFromDir } from "./science-skill-labels";

export interface PluginUpstreamMeta {
	readonly repo: string;
	readonly ref: string;
	readonly subdirPath?: string;
	readonly commitSha: string;
	readonly lastCheckedAt?: string;
}

export interface InstalledPluginRecord {
	readonly installId: string;
	readonly pluginKey: string;
	readonly sourceKey: string;
	readonly sourceKind: PluginSourceKind;
	readonly revision: string;
	readonly activeRevision: string;
	readonly scope: PluginScope;
	readonly projectCwd?: string;
	readonly enabled: boolean;
	readonly disabledProjects: readonly string[];
	readonly disabledSkillIds: readonly string[];
	readonly installedAt: string;
	readonly updatedAt: string;
	readonly upstream?: PluginUpstreamMeta;
	readonly manifest: DronePluginManifest;
}

export interface PluginRegistryDocument {
	readonly schemaVersion: 1;
	readonly revision: number;
	readonly updatedAt: string;
	readonly plugins: readonly InstalledPluginRecord[];
	readonly componentOwners: ComponentOwnersTable;
}

export interface AvailabilityInputs {
	readonly cwd?: string;
	readonly accountStatus?: PluginAccountStatus;
	readonly health?: PluginHealthStatus;
	readonly unavailableReasons?: readonly string[];
}

const REGISTRY_LOCKS = new Map<string, Promise<unknown>>();

function createEmptyRegistry(): PluginRegistryDocument {
	return {
		schemaVersion: 1,
		revision: 0,
		updatedAt: new Date(0).toISOString(),
		plugins: [],
		componentOwners: {},
	};
}

export function resolvePluginsRootDir(agentDir: string): string {
	return join(agentDir, "drone", "plugins");
}

export function resolveRegistryPath(agentDir: string): string {
	return join(resolvePluginsRootDir(agentDir), "registry.json");
}

export function computePluginAvailability(
	record: InstalledPluginRecord | undefined,
	inputs?: AvailabilityInputs,
): PluginAvailabilityDto {
	if (!record) {
		return {
			installed: false,
			enabledInProject: false,
			accountStatus: inputs?.accountStatus ?? "not_required",
			health: "stopped",
			...(inputs?.unavailableReasons?.length ? { unavailableReasons: inputs.unavailableReasons } : {}),
		};
	}
	const cwd = inputs?.cwd;
	const disabledInCwd = Boolean(cwd && record.disabledProjects.includes(cwd));
	const enabledInProject =
		record.enabled &&
		!disabledInCwd &&
		(record.scope === "global" || !cwd || !record.projectCwd || record.projectCwd === cwd);
	const hasRequiredProvider = record.manifest.providers.some((p) => p.required);
	const accountStatus = inputs?.accountStatus ?? (hasRequiredProvider ? "missing" : "not_required");
	const health = inputs?.health ?? (enabledInProject ? "healthy" : "stopped");
	const reasons = [...(inputs?.unavailableReasons ?? [])];
	if (!enabledInProject) reasons.push("disabled_in_project");
	if (accountStatus === "missing") reasons.push("required_account_missing");
	if (accountStatus === "paused_drift") reasons.push("grant_paused_domain_drift");
	if (accountStatus === "expired") reasons.push("account_expired");
	return {
		installed: true,
		enabledInProject,
		accountStatus,
		health,
		...(reasons.length > 0 ? { unavailableReasons: reasons } : {}),
	};
}

export function toInstalledSummaryDto(
	record: InstalledPluginRecord,
	inputs?: AvailabilityInputs,
): PluginInstalledSummaryDto {
	return {
		installId: record.installId,
		pluginKey: record.pluginKey,
		sourceKey: record.sourceKey,
		sourceKind: record.sourceKind,
		revision: record.revision,
		name: record.manifest.displayName as PluginLocalizedText,
		category: record.manifest.category as PluginLocalizedText,
		description: record.manifest.description as PluginLocalizedText,
		version: record.manifest.version,
		license: record.manifest.license,
		scope: record.scope,
		enabled: record.enabled,
		installedAt: record.installedAt,
		updatedAt: record.updatedAt,
		availability: computePluginAvailability(record, inputs),
		skillCount: record.manifest.skills.length,
		mcpCount: record.manifest.mcpServers.length,
		viewCount: record.manifest.sidecars.length,
	};
}

export class PluginRegistryStore {
	readonly rootDir: string;
	readonly filePath: string;

	constructor(agentDir: string) {
		this.rootDir = resolvePluginsRootDir(agentDir);
		this.filePath = resolveRegistryPath(agentDir);
	}

	read(): PluginRegistryDocument {
		const st = lstatSync(this.filePath, { throwIfNoEntry: false });
		if (!st) return createEmptyRegistry();
		if (st.isSymbolicLink() || !st.isFile()) {
			throw new NshHostError("INVALID_PATH", "Refused symlink or non-regular plugins registry.json");
		}
		const raw = readFileSync(this.filePath, "utf8");
		let parsed: unknown;
		try {
			parsed = safeJsonParse(raw);
		} catch {
			throw new NshHostError("CORRUPT_REGISTRY", "Failed to parse plugins/registry.json");
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new NshHostError("CORRUPT_REGISTRY", "Invalid plugins/registry.json root");
		}
		const rec = parsed as Partial<PluginRegistryDocument>;
		if (rec.schemaVersion !== 1 || !Array.isArray(rec.plugins) || typeof rec.revision !== "number") {
			throw new NshHostError("CORRUPT_REGISTRY", "Unsupported or corrupt plugins/registry.json schema");
		}
		const owners =
			rec.componentOwners && typeof rec.componentOwners === "object" && !Array.isArray(rec.componentOwners)
				? rec.componentOwners
				: {};
		return {
			schemaVersion: 1,
			revision: rec.revision,
			updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : new Date(0).toISOString(),
			plugins: rec.plugins,
			componentOwners: owners,
		};
	}

	async withLock<T>(fn: () => Promise<T> | T): Promise<T> {
		const prev = REGISTRY_LOCKS.get(this.filePath) ?? Promise.resolve();
		let release!: () => void;
		const gate = new Promise<void>((res) => {
			release = res;
		});
		const nextChain = prev.then(() => gate);
		REGISTRY_LOCKS.set(this.filePath, nextChain);
		await prev;
		try {
			return await fn();
		} finally {
			release();
			if (REGISTRY_LOCKS.get(this.filePath) === nextChain) {
				REGISTRY_LOCKS.delete(this.filePath);
			}
		}
	}

	writeLocked(
		nextDoc: Omit<PluginRegistryDocument, "schemaVersion" | "revision" | "updatedAt">,
		expectedRevision?: number,
	): PluginRegistryDocument {
		const current = this.read();
		if (expectedRevision !== undefined && current.revision !== expectedRevision) {
			throw new NshHostError(
				"REVISION_CONFLICT",
				`Plugin registry revision mismatch: expected ${expectedRevision}, got ${current.revision}`,
			);
		}
		const st = lstatSync(this.filePath, { throwIfNoEntry: false });
		if (st && (st.isSymbolicLink() || !st.isFile())) {
			throw new NshHostError("INVALID_PATH", "Refused symlink at plugins/registry.json");
		}
		const committed: PluginRegistryDocument = {
			schemaVersion: 1,
			revision: current.revision + 1,
			updatedAt: new Date().toISOString(),
			plugins: nextDoc.plugins,
			componentOwners: nextDoc.componentOwners,
		};
		const serialized = `${JSON.stringify(committed, null, 2)}\n`;
		atomicWriteFileSync(this.filePath, serialized, { mode: 0o600, dirMode: 0o700 });
		if (readFileSync(this.filePath, "utf8") !== serialized) {
			throw new NshHostError("IO_ERROR", "Read-back verification failed for plugins/registry.json");
		}
		return committed;
	}
}

export function buildPluginPreviewResult(
	manifest: DronePluginManifest,
	previewDigest: string,
	existing?: InstalledPluginRecord,
): PluginPreviewResult {
	const prevSkills = new Set(existing?.manifest.skills.map((s) => s.id) ?? []);
	const nextSkills = new Set(manifest.skills.map((s) => s.id));
	const prevDomains = new Set(existing?.manifest.domains ?? []);
	const nextDomains = new Set(manifest.domains);
	const diff = existing
		? {
				previousRevision: existing.revision,
				nextRevision: previewDigest.slice(0, 16),
				addedSkills: [...nextSkills].filter((id) => !prevSkills.has(id)),
				removedSkills: [...prevSkills].filter((id) => !nextSkills.has(id)),
				addedDomains: [...nextDomains].filter((d) => !prevDomains.has(d)),
				removedDomains: [...prevDomains].filter((d) => !nextDomains.has(d)),
			}
		: undefined;
	return {
		previewDigest,
		sourceKind: manifest.sourceKind,
		sourceKey: manifest.sourceKey,
		pluginKey: manifest.pluginKey,
		name: manifest.displayName,
		version: manifest.version,
		license: manifest.license,
		blocked: manifest.risks.some((r) => r.severity === "block"),
		domains: manifest.domains,
		executableFiles: manifest.executableFiles,
		writePermissions: manifest.writePermissions,
		risks: manifest.risks,
		prompts: manifest.prompts,
		commands: manifest.commands,
		skillIds: manifest.skills.map((s) => s.id),
		mcpServerIds: manifest.mcpServers.map((m) => m.id),
		viewIds: manifest.sidecars.map((s) => s.id),
		...(diff ? { diff } : {}),
		...(manifest.subPackages ? { subPackages: manifest.subPackages } : {}),
	};
}

function formatSourceDisplay(manifest: DronePluginManifest, pack?: SciencePackDefinition): string {
	if (pack?.sourceDisplay) return pack.sourceDisplay;
	if (manifest.sourceKey.startsWith("local:")) {
		return `local · ${basename(manifest.sourceKey.slice("local:".length))}`;
	}
	return manifest.sourceKey;
}

function buildSkillItemDtos(
	manifest: DronePluginManifest,
	registry: PluginRegistryDocument,
	revDir: string | undefined,
	disabledSkills: ReadonlySet<string>,
): PluginDetailDto["skills"] {
	return manifest.skills.map((s) => {
		const label = getScienceSkillLabel(s.id);
		const skillDir = revDir ? join(revDir, s.relativePath) : undefined;
		const readableDoc = Boolean(skillDir && existsSync(join(skillDir, "SKILL.md")));
		const dirMeta = skillDir ? readSkillMetadataFromDir(skillDir) : { hasScripts: false };
		const name = label ? label.name[0] : (dirMeta.name ?? s.name);
		const nameEn = label ? label.name[1] : (dirMeta.name ?? s.name);
		const description = label ? label.summary[0] : dirMeta.description;
		const descriptionEn = label ? label.summary[1] : dirMeta.description;
		return {
			id: s.id,
			name,
			nameEn,
			enabled: !disabledSkills.has(s.id),
			hasScripts: s.hasScripts || dirMeta.hasScripts,
			...(description ? { description, summary: description } : {}),
			...(descriptionEn ? { descriptionEn } : {}),
			...(s.license ? { license: s.license } : {}),
			readableDoc,
			ownerCount: getComponentOwnerCount(registry.componentOwners, makeComponentKey("skill", s.id)),
		};
	});
}

export function buildPluginDetailDto(input: {
	readonly rootDir: string;
	readonly registry: PluginRegistryDocument;
	readonly manifest: DronePluginManifest;
	readonly record?: InstalledPluginRecord;
	readonly pack?: SciencePackDefinition;
	readonly cwd?: string;
	readonly acc?: {
		readonly accountStatus?: PluginAccountStatus;
		readonly accounts: readonly AccountSummaryDto[];
		readonly grants: readonly GrantSummaryDto[];
	};
	readonly perm?: { readonly mtimeMs?: number; readonly rules: readonly PluginPermissionRuleDto[] };
	readonly sidecars?: readonly PluginUiViewDto[];
}): PluginDetailDto {
	const { rootDir, registry, manifest, record, pack, cwd, acc, perm, sidecars } = input;
	const disabledSkills = new Set(record?.disabledSkillIds ?? []);
	const revDir = record ? join(rootDir, record.installId, "revisions", record.activeRevision) : undefined;
	return {
		pluginKey: manifest.pluginKey,
		sourceKey: manifest.sourceKey,
		...(record ? { installId: record.installId, revision: record.revision } : {}),
		name: manifest.displayName,
		category: manifest.category,
		description: manifest.description,
		sourcesSummary: pack?.sourcesSummary ?? manifest.domains.join(" · "),
		sourceDisplay: formatSourceDisplay(manifest, pack),
		version: manifest.version,
		license: manifest.license,
		availability: computePluginAvailability(record, {
			cwd,
			...(acc?.accountStatus ? { accountStatus: acc.accountStatus } : {}),
		}),
		prompts: manifest.prompts,
		promptItems:
			pack?.promptItems ??
			manifest.prompts.map((text) => ({
				text,
				...(manifest.sidecars[0] ? { viewId: manifest.sidecars[0].id } : {}),
			})),
		commands: manifest.commands,
		providers: manifest.providers,
		accounts: acc?.accounts ?? [],
		grants: acc?.grants ?? [],
		skills: buildSkillItemDtos(manifest, registry, revDir, disabledSkills),
		mcpServers: pack
			? toPackMcpDtos(pack)
			: manifest.mcpServers.map((m) => ({
					id: m.id,
					transport: m.transport,
					exposure: m.exposure,
					state: "idle",
					...(m.provider ? { provider: m.provider } : {}),
					...(m.url ? { url: m.url } : {}),
					...(m.command ? { command: m.command } : {}),
					...(m.args ? { args: m.args } : {}),
					toolCount: 0,
					toolsLoaded: false,
				})),
		permissions: perm?.rules ?? [],
		...(perm?.mtimeMs !== undefined ? { permissionsMtimeMs: perm.mtimeMs } : {}),
		views:
			sidecars ??
			manifest.sidecars.map((s) => ({
				id: s.id,
				name: s.name,
				ownerPluginKey: manifest.pluginKey,
				state: "idle",
				compatible: true,
			})),
	};
}
