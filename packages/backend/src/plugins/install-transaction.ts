import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { PluginScope } from "@gyoungwe/drone-contracts/nsh-protocol";
import { atomicWriteFileSync } from "../atomic-write";
import { safeJsonParse } from "../nsh-host/handlers/skills-fetch";
import { NshHostError } from "../nsh-host/types";
import {
	addComponentOwners,
	type ComponentKey,
	makeComponentKey,
	planComponentRemoval,
	reconcileComponentOwners,
} from "./component-owners";
import type { DronePluginManifest } from "./manifest";
import {
	computePreviewDigest,
	deriveInstallId,
	detectPreExistingUserMcpServers,
	removePluginMcpServersOnRemove,
	syncPluginMcpServersOnInstall,
} from "./plugin-mcp-sync";
import { type InstalledPluginRecord, PluginRegistryStore, type PluginUpstreamMeta } from "./registry";
import {
	detectPreExistingUserSkills,
	projectManagedSkills,
	removeProjectedSkills,
	resolveSkillsProjectionRoot,
	syncToggledSkillProjections,
} from "./science-fetch";
import { copyStaticSnapshot, type SafeSourceFile } from "./source-tree";

export { computePreviewDigest, deriveInstallId };

export interface TransactionJournalEntry {
	readonly txId: string;
	readonly installId: string;
	readonly revisionDigest: string;
	readonly stagingDir: string;
	readonly targetRevisionDir: string;
	readonly status: "staging" | "committed" | "rolled_back";
	readonly createdAt: string;
}

export interface InstallTransactionInput {
	readonly manifest: DronePluginManifest;
	readonly files: readonly SafeSourceFile[];
	readonly scope: PluginScope;
	readonly projectCwd?: string;
	readonly expectedPreviewDigest: string;
	readonly installId?: string;
	readonly upstream?: PluginUpstreamMeta;
	readonly preExistingUserComponents?: ReadonlySet<ComponentKey>;
}

export interface InstallTransactionOutcome {
	readonly record: InstalledPluginRecord;
	readonly registryRevision: number;
	readonly revisionDir: string;
}

export interface RemoveTransactionOutcome {
	readonly installId: string;
	readonly removedComponents: readonly string[];
	readonly retainedSharedComponents: readonly string[];
	readonly registryRevision: number;
}

function toggleSetItem(list: readonly string[], item: string, include: boolean): string[] {
	const set = new Set(list);
	if (include) set.add(item);
	else set.delete(item);
	return [...set].sort();
}
function collectManifestComponentKeys(manifest: DronePluginManifest): ComponentKey[] {
	return [
		...manifest.skills.map((s) => makeComponentKey("skill", s.id)),
		...manifest.mcpServers.map((m) => makeComponentKey("mcp", m.id)),
		...manifest.sidecars.map((v) => makeComponentKey("view", v.id)),
	];
}

export class PluginInstallTransactionManager {
	readonly agentDir: string;
	readonly store: PluginRegistryStore;
	readonly stagingRoot: string;
	readonly journalRoot: string;

	constructor(agentDir: string) {
		this.agentDir = agentDir;
		this.store = new PluginRegistryStore(agentDir);
		this.stagingRoot = join(this.store.rootDir, ".staging");
		this.journalRoot = join(this.store.rootDir, ".journal");
	}

	private writeJournal(entry: TransactionJournalEntry): string {
		const path = join(this.journalRoot, `${entry.txId}.json`);
		atomicWriteFileSync(path, `${JSON.stringify(entry, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
		return path;
	}
	async recoverPendingTransactions(): Promise<number> {
		if (!existsSync(this.journalRoot)) return 0;
		const files = await readdir(this.journalRoot);
		let recovered = 0;
		for (const name of files) {
			if (!name.endsWith(".json")) continue;
			const jPath = join(this.journalRoot, name);
			try {
				const entry = safeJsonParse<TransactionJournalEntry>(readFileSync(jPath, "utf8"));
				if (entry.status === "staging") {
					await rm(entry.stagingDir, { recursive: true, force: true }).catch(() => undefined);
					const reg = this.store.read();
					const isActive = reg.plugins.some(
						(p) => p.installId === entry.installId && p.activeRevision === entry.revisionDigest,
					);
					if (!isActive) {
						await rm(entry.targetRevisionDir, { recursive: true, force: true }).catch(() => undefined);
					}
					recovered += 1;
				}
			} catch {
				// Best-effort cleanup of corrupt journal file
			}
			await rm(jPath, { force: true }).catch(() => undefined);
		}
		return recovered;
	}

	private async stageRevisionDir(
		stagingDir: string,
		revisionsRoot: string,
		targetRevisionDir: string,
		input: InstallTransactionInput,
	): Promise<void> {
		await copyStaticSnapshot(input.files, stagingDir);
		atomicWriteFileSync(
			join(stagingDir, "manifest.normalized.json"),
			`${JSON.stringify(input.manifest, null, 2)}\n`,
			{ mode: 0o600, dirMode: 0o700 },
		);
		await mkdir(revisionsRoot, { recursive: true, mode: 0o700 });
		if (existsSync(targetRevisionDir)) await rm(targetRevisionDir, { recursive: true, force: true });
		await rename(stagingDir, targetRevisionDir);
	}

	private commitRecord(
		current: ReturnType<PluginRegistryStore["read"]>,
		existing: InstalledPluginRecord | undefined,
		installId: string,
		revisionDigest: string,
		input: InstallTransactionInput,
	): { readonly record: InstalledPluginRecord; readonly registryRevision: number } {
		const now = new Date().toISOString();
		const upstream = input.upstream ?? existing?.upstream;
		const record: InstalledPluginRecord = {
			installId,
			pluginKey: input.manifest.pluginKey,
			sourceKey: input.manifest.sourceKey,
			sourceKind: input.manifest.sourceKind,
			revision: revisionDigest,
			activeRevision: revisionDigest,
			scope: input.scope,
			...(input.projectCwd ? { projectCwd: input.projectCwd } : {}),
			enabled: existing?.enabled ?? true,
			disabledProjects: existing?.disabledProjects ?? [],
			disabledSkillIds: existing?.disabledSkillIds ?? [],
			installedAt: existing?.installedAt ?? now,
			updatedAt: now,
			...(upstream ? { upstream } : {}),
			manifest: input.manifest,
		};
		const nextPlugins = existing
			? current.plugins.map((p) => (p.installId === installId ? record : p))
			: [...current.plugins, record];
		const nextOwners = existing
			? reconcileComponentOwners(
					current.componentOwners,
					installId,
					collectManifestComponentKeys(input.manifest),
					input.preExistingUserComponents,
				)
			: addComponentOwners(
					current.componentOwners,
					installId,
					collectManifestComponentKeys(input.manifest),
					input.preExistingUserComponents,
				);
		const committed = this.store.writeLocked(
			{ plugins: nextPlugins, componentOwners: nextOwners },
			current.revision,
		);
		return { record, registryRevision: committed.revision };
	}

	private async commitWithProjection(
		current: ReturnType<PluginRegistryStore["read"]>,
		existing: InstalledPluginRecord | undefined,
		installId: string,
		revisionDigest: string,
		input: InstallTransactionInput,
	): Promise<{ readonly record: InstalledPluginRecord; readonly registryRevision: number }> {
		const projectionRoot = resolveSkillsProjectionRoot(this.agentDir, input.scope, input.projectCwd);
		const skillIds = input.manifest.skills.map((s) => s.id);
		const mcpIds = input.manifest.mcpServers.map((m) => m.id);
		const mergedUserComponents = new Set<ComponentKey>([
			...(input.preExistingUserComponents ?? []),
			...detectPreExistingUserSkills(projectionRoot, skillIds, current.componentOwners),
			...detectPreExistingUserMcpServers(
				this.agentDir,
				mcpIds,
				current.componentOwners,
				input.scope,
				input.projectCwd,
			),
		]);
		const result = this.commitRecord(current, existing, installId, revisionDigest, {
			...input,
			preExistingUserComponents: mergedUserComponents,
		});
		const nextOwners = this.store.read().componentOwners;
		try {
			await projectManagedSkills(projectionRoot, input.files, nextOwners);
			await syncPluginMcpServersOnInstall(
				this.agentDir,
				input.manifest,
				input.scope,
				input.projectCwd,
				nextOwners,
			);
		} catch (err) {
			this.store.writeLocked({ plugins: current.plugins, componentOwners: current.componentOwners });
			throw err;
		}
		if (existing) {
			const dropped = Object.entries(current.componentOwners)
				.filter(([k, r]) => r.managedByDrone && r.owners.includes(installId) && !Object.hasOwn(nextOwners, k))
				.map(([k]) => k as ComponentKey);
			await removeProjectedSkills(projectionRoot, dropped);
			await removePluginMcpServersOnRemove(this.agentDir, dropped, input.scope, input.projectCwd);
		}
		return result;
	}

	async install(
		input: InstallTransactionInput,
		hooks?: { readonly beforeCommit?: () => Promise<void> | void },
	): Promise<InstallTransactionOutcome> {
		const actualDigest = computePreviewDigest({
			manifest: input.manifest,
			files: input.files,
			scope: input.scope,
			projectCwd: input.projectCwd,
		});
		if (actualDigest !== input.expectedPreviewDigest) {
			throw new NshHostError(
				"PREVIEW_DIGEST_MISMATCH",
				"Plugin source or manifest changed since preview; please re-preview before installing.",
			);
		}
		return this.store.withLock(async () => {
			const current = this.store.read();
			const existing = input.installId
				? current.plugins.find((p) => p.installId === input.installId)
				: current.plugins.find(
						(p) =>
							p.pluginKey === input.manifest.pluginKey &&
							p.scope === input.scope &&
							(p.projectCwd ?? "") === (input.projectCwd ?? ""),
					);
			const installId =
				existing?.installId ??
				input.installId ??
				deriveInstallId(input.manifest.pluginKey, input.scope, input.projectCwd);
			const revisionDigest = actualDigest.slice(0, 16);
			const txId = randomUUID();
			const stagingDir = join(this.stagingRoot, txId);
			const revisionsRoot = join(this.store.rootDir, installId, "revisions");
			const targetRevisionDir = join(revisionsRoot, revisionDigest);
			const journalEntry: TransactionJournalEntry = {
				txId,
				installId,
				revisionDigest,
				stagingDir,
				targetRevisionDir,
				status: "staging",
				createdAt: new Date().toISOString(),
			};
			const journalPath = this.writeJournal(journalEntry);
			let movedToTarget = false;
			try {
				await this.stageRevisionDir(stagingDir, revisionsRoot, targetRevisionDir, input);
				movedToTarget = true;
				await hooks?.beforeCommit?.();
				const { record, registryRevision } = await this.commitWithProjection(
					current,
					existing,
					installId,
					revisionDigest,
					input,
				);
				await rm(journalPath, { force: true }).catch(() => undefined);
				return { record, registryRevision, revisionDir: targetRevisionDir };
			} catch (err) {
				await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
				if (movedToTarget && (!existing || existing.activeRevision !== revisionDigest)) {
					await rm(targetRevisionDir, { recursive: true, force: true }).catch(() => undefined);
				}
				this.writeJournal({ ...journalEntry, status: "rolled_back" });
				await rm(journalPath, { force: true }).catch(() => undefined);
				throw err;
			}
		});
	}

	async remove(installId: string): Promise<RemoveTransactionOutcome> {
		return this.store.withLock(async () => {
			const current = this.store.read();
			const target = current.plugins.find((p) => p.installId === installId);
			if (!target) {
				throw new NshHostError("NOT_FOUND", `Installed plugin not found: ${installId}`);
			}
			const plan = planComponentRemoval(current.componentOwners, installId);
			const nextPlugins = current.plugins.filter((p) => p.installId !== installId);
			const committed = this.store.writeLocked(
				{ plugins: nextPlugins, componentOwners: plan.nextTable },
				current.revision,
			);
			const projectionRoot = resolveSkillsProjectionRoot(this.agentDir, target.scope, target.projectCwd);
			await removeProjectedSkills(projectionRoot, plan.removableKeys);
			await removePluginMcpServersOnRemove(
				this.agentDir,
				plan.removableKeys,
				target.scope,
				target.projectCwd,
			);
			await rm(join(this.store.rootDir, installId), { recursive: true, force: true }).catch(() => undefined);
			return {
				installId,
				removedComponents: plan.removableKeys,
				retainedSharedComponents: [...plan.retainedSharedKeys, ...plan.retainedUserKeys],
				registryRevision: committed.revision,
			};
		});
	}

	async toggle(input: {
		readonly installId: string;
		readonly enabled: boolean;
		readonly cwd?: string;
		readonly skillId?: string;
	}): Promise<{ readonly enabled: boolean; readonly registryRevision: number }> {
		return this.store.withLock(async () => {
			const current = this.store.read();
			const target = current.plugins.find((p) => p.installId === input.installId);
			if (!target) throw new NshHostError("NOT_FOUND", `Installed plugin not found: ${input.installId}`);
			const now = new Date().toISOString();
			const updated: InstalledPluginRecord = input.skillId
				? {
						...target,
						disabledSkillIds: toggleSetItem(target.disabledSkillIds, input.skillId, !input.enabled),
						updatedAt: now,
					}
				: input.cwd
					? {
							...target,
							disabledProjects: toggleSetItem(target.disabledProjects, input.cwd, !input.enabled),
							updatedAt: now,
						}
					: { ...target, enabled: input.enabled, updatedAt: now };
			const nextPlugins = current.plugins.map((p) => (p.installId === input.installId ? updated : p));
			const committed = this.store.writeLocked(
				{ plugins: nextPlugins, componentOwners: current.componentOwners },
				current.revision,
			);
			const affected = input.skillId
				? [input.skillId]
				: !input.cwd
					? target.manifest.skills.map((s) => s.id)
					: [];
			if (affected.length > 0) {
				const projectionRoot = resolveSkillsProjectionRoot(this.agentDir, target.scope, target.projectCwd);
				const scopedPlugins = nextPlugins.filter(
					(p) => resolveSkillsProjectionRoot(this.agentDir, p.scope, p.projectCwd) === projectionRoot,
				);
				await syncToggledSkillProjections({
					projectionRoot,
					pluginsRootDir: this.store.rootDir,
					componentOwners: current.componentOwners,
					allPlugins: scopedPlugins,
					affectedSkillIds: affected,
				});
			}
			return { enabled: input.enabled, registryRevision: committed.revision };
		});
	}
}
