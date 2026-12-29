import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type {
	GrantSummaryDto,
	PluginGrantStatus,
	PluginSecretDelivery,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { atomicWriteFileSync } from "../atomic-write";
import { withVaultPathLock } from "../extensions/credential-vault";
import { NshHostError } from "../nsh-host/types";
import {
	assertTrustedProviderPolicy,
	canonicalizeProviderId,
	computeDomainsHash,
	computeGrantDriftDiff,
	type GrantDeclaration,
	type GrantFreezeEvent,
	getTrustedProvider,
	normalizeGrantDomain,
	normalizeGrantDomains,
	type StoredGrantRecord,
} from "./provider-registry";

export { computeDomainsHash, type GrantDeclaration, normalizeGrantDomain };

interface GrantsDoc {
	readonly schemaVersion: 1;
	readonly revision: number;
	readonly generation: number;
	readonly grants: readonly StoredGrantRecord[];
}

export type CreateGrantInput = Pick<
	GrantSummaryDto,
	"accountId" | "provider" | "consumerKind" | "consumerId" | "scope" | "domains" | "delivery" | "envKeys"
> & {
	readonly projectCwd?: string | null;
	readonly issuer?: string;
	readonly audience?: string;
	readonly revision?: string;
};

export type GrantFilter = Partial<
	Pick<GrantSummaryDto, "grantId" | "provider" | "consumerId" | "consumerKind" | "accountId">
> & { readonly projectCwd?: string; readonly markExpired?: boolean };

const uniq = (list: readonly string[]) => [...new Set(list.map((s) => s.trim()).filter(Boolean))].sort();

export function toGrantSummaryDto(r: StoredGrantRecord): GrantSummaryDto {
	const { issuer: _i, audience: _a, generation: _g, pendingDeclaration: _p, ...dto } = r;
	return dto;
}

function matches(g: StoredGrantRecord, f: GrantFilter, prov?: string): boolean {
	if (f.grantId && g.grantId !== f.grantId) return false;
	if (prov && g.provider !== prov) return false;
	if (f.consumerId && g.consumerId !== f.consumerId) return false;
	if (f.consumerKind && g.consumerKind !== f.consumerKind) return false;
	if (f.accountId && g.accountId !== f.accountId) return false;
	return f.projectCwd === undefined || g.scope !== "project" || g.projectCwd === f.projectCwd;
}

export class GrantService {
	readonly filePath: string;
	private readonly listeners = new Set<(event: GrantFreezeEvent) => void>();

	constructor(agentDir: string) {
		this.filePath = join(agentDir, "drone", "plugins", "grants.json");
	}

	onFreezeOrRotate(listener: (event: GrantFreezeEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private emit(reason: GrantFreezeEvent["reason"], g: StoredGrantRecord, generation: number): void {
		const ev: GrantFreezeEvent = {
			reason,
			grantId: g.grantId,
			provider: g.provider,
			consumerKind: g.consumerKind,
			consumerId: g.consumerId,
			projectCwd: g.projectCwd ?? null,
			generation,
		};
		for (const listener of this.listeners) listener(ev);
	}

	private readDoc(): GrantsDoc {
		const st = lstatSync(this.filePath, { throwIfNoEntry: false });
		if (!st) return { schemaVersion: 1, revision: 0, generation: 1, grants: [] };
		if (st.isSymbolicLink() || !st.isFile()) throw new NshHostError("INVALID_PATH", "Refused symlink");
		const raw: unknown = JSON.parse(readFileSync(this.filePath, "utf8"));
		const doc = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Partial<GrantsDoc>) : null;
		if (doc?.schemaVersion !== 1 || !Array.isArray(doc.grants)) {
			throw new NshHostError("CORRUPT_GRANTS", "Corrupt grants.json");
		}
		return {
			schemaVersion: 1,
			revision: doc.revision ?? 0,
			generation: doc.generation ?? 1,
			grants: doc.grants,
		};
	}

	private commit(doc: GrantsDoc, grants: readonly StoredGrantRecord[]): number {
		if (existsSync(this.filePath)) {
			const st = lstatSync(this.filePath);
			if (st.isSymbolicLink() || !st.isFile()) throw new NshHostError("INVALID_PATH", "Refused symlink");
		}
		const generation = doc.generation + 1;
		const body = `${JSON.stringify({ schemaVersion: 1, revision: doc.revision + 1, generation, grants }, null, 2)}\n`;
		atomicWriteFileSync(this.filePath, body, { mode: 0o600, dirMode: 0o700 });
		if (readFileSync(this.filePath, "utf8") !== body)
			throw new NshHostError("IO_ERROR", "Read-back mismatch");
		return generation;
	}

	private mutate<T>(fn: (doc: GrantsDoc) => T): Promise<T> {
		return withVaultPathLock(this.filePath, async () => fn(this.readDoc()));
	}

	private byId(doc: GrantsDoc, id: string): StoredGrantRecord {
		const found = doc.grants.find((g) => g.grantId === id);
		if (!found) throw new NshHostError("NOT_FOUND", `Grant not found: ${id}`);
		return found;
	}

	private replace(doc: GrantsDoc, updated: StoredGrantRecord): number {
		return this.commit(
			doc,
			doc.grants.map((g) => (g.grantId === updated.grantId ? updated : g)),
		);
	}
	getGeneration(): number {
		return this.readDoc().generation;
	}
	getGrant(grantId: string): StoredGrantRecord | null {
		return this.readDoc().grants.find((g) => g.grantId === grantId) ?? null;
	}

	listGrants(filter?: GrantFilter): {
		readonly revision: number;
		readonly grants: readonly GrantSummaryDto[];
	} {
		const doc = this.readDoc();
		const prov = filter?.provider ? canonicalizeProviderId(filter.provider) : undefined;
		const list = filter ? doc.grants.filter((g) => matches(g, filter, prov)) : doc.grants;
		return { revision: doc.revision, grants: list.map(toGrantSummaryDto) };
	}

	/** Strict isolation: never inherits grants across packages or across distinct projects. */
	findActiveGrant(
		q: Pick<GrantSummaryDto, "consumerKind" | "consumerId" | "provider"> & {
			readonly projectCwd?: string | null;
		},
	): StoredGrantRecord | null {
		const prov = canonicalizeProviderId(q.provider);
		const scoped = this.readDoc().grants.filter(
			(g) => g.consumerKind === q.consumerKind && g.consumerId === q.consumerId && g.provider === prov,
		);
		if (q.projectCwd) {
			const proj = scoped.find((g) => g.scope === "project" && g.projectCwd === q.projectCwd);
			// A frozen/revoked/expired project grant must block fallback to a global grant.
			if (proj) return proj.status === "active" ? proj : null;
		}
		return (
			scoped.find((g) => g.scope === "global" && (g.projectCwd ?? null) === null && g.status === "active") ??
			null
		);
	}

	private buildActiveGrantRecord(
		doc: GrantsDoc,
		input: CreateGrantInput,
		prev?: StoredGrantRecord,
	): StoredGrantRecord {
		const provider = canonicalizeProviderId(input.provider);
		const policy = getTrustedProvider(provider);
		const domains = normalizeGrantDomains(
			input.domains.length ? input.domains : (policy?.allowedDomains ?? []),
		);
		const envKeys = uniq(input.envKeys);
		const issuer = input.issuer ?? policy?.issuer;
		const audience = input.audience ?? policy?.audience;
		assertTrustedProviderPolicy({ provider, domains, delivery: input.delivery, envKeys, issuer, audience });
		if (input.scope === "project" && !input.projectCwd?.trim()) {
			throw new NshHostError("INVALID_ARGS", "projectCwd is required for project-scoped grants");
		}
		const cwd = input.scope === "project" ? (input.projectCwd?.trim() ?? null) : null;
		const domainsHash = computeDomainsHash({
			domains,
			envKeys,
			delivery: input.delivery,
			issuer,
			audience,
			scope: input.scope,
		});
		const now = new Date().toISOString();
		return {
			grantId: prev?.grantId ?? `grant_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
			accountId: input.accountId,
			provider,
			consumerKind: input.consumerKind,
			consumerId: input.consumerId,
			projectCwd: cwd,
			scope: input.scope,
			domains,
			domainsHash,
			delivery: input.delivery,
			envKeys,
			...(issuer ? { issuer } : {}),
			...(audience ? { audience } : {}),
			revision: input.revision ?? prev?.revision ?? "1",
			status: "active",
			generation: doc.generation + 1,
			driftDiff: null,
			pendingDeclaration: null,
			grantedAt: prev?.grantedAt ?? now,
			updatedAt: now,
		};
	}

	private findScopedGrant(
		doc: GrantsDoc,
		q: Pick<CreateGrantInput, "scope" | "consumerKind" | "consumerId"> & {
			readonly provider: string;
			readonly cwd: string | null;
		},
	): StoredGrantRecord | undefined {
		return doc.grants.find(
			(g) =>
				g.scope === q.scope &&
				matches(
					g,
					{ consumerKind: q.consumerKind, consumerId: q.consumerId, ...(q.cwd ? { projectCwd: q.cwd } : {}) },
					q.provider,
				),
		);
	}

	createGrant(input: CreateGrantInput): Promise<GrantSummaryDto> {
		return this.mutate((doc) => {
			const provider = canonicalizeProviderId(input.provider);
			const cwd = input.scope === "project" ? (input.projectCwd?.trim() ?? null) : null;
			const prev = this.findScopedGrant(doc, { ...input, provider, cwd });
			const rec = this.buildActiveGrantRecord(doc, input, prev);
			this.commit(doc, [...doc.grants.filter((g) => g.grantId !== rec.grantId), rec]);
			return toGrantSummaryDto(rec);
		});
	}

	checkDeclarationAndFreeze(grantId: string, nextDecl: GrantDeclaration) {
		return this.mutate((doc) => {
			const prev = this.byId(doc, grantId);
			const domains = normalizeGrantDomains(nextDecl.domains);
			const envKeys = uniq(nextDecl.envKeys);
			const normalized: GrantDeclaration = { ...nextDecl, domains, envKeys };
			const nextHash = computeDomainsHash(normalized);
			if (nextHash === prev.domainsHash && prev.status === "active") {
				return { drifted: false, grant: toGrantSummaryDto(prev) };
			}
			const driftDiff = computeGrantDriftDiff(prev, {
				domains,
				envKeys,
				delivery: nextDecl.delivery,
				domainsHash: nextHash,
			});
			const updated: StoredGrantRecord = {
				...prev,
				status: "paused_domain_drift",
				generation: doc.generation + 1,
				driftDiff,
				pendingDeclaration: normalized,
				updatedAt: new Date().toISOString(),
			};
			this.emit("domain_drift", updated, this.replace(doc, updated));
			return { drifted: true, grant: toGrantSummaryDto(updated) };
		});
	}

	resignGrant(grantId: string, expectedDomainsHash: string, revision?: string): Promise<GrantSummaryDto> {
		return this.mutate((doc) => {
			const prev = this.byId(doc, grantId);
			if ((prev.driftDiff?.nextDomainsHash ?? prev.domainsHash) !== expectedDomainsHash) {
				throw new NshHostError("HASH_MISMATCH", "Expected domainsHash mismatch");
			}
			const p = prev.pendingDeclaration;
			const domains = p ? normalizeGrantDomains(p.domains) : prev.domains;
			const envKeys = p ? uniq(p.envKeys) : prev.envKeys;
			const delivery = p?.delivery ?? prev.delivery;
			const issuer = p?.issuer ?? prev.issuer;
			const audience = p?.audience ?? prev.audience;
			assertTrustedProviderPolicy({ provider: prev.provider, domains, delivery, envKeys, issuer, audience });
			const updated: StoredGrantRecord = {
				...prev,
				domains,
				envKeys,
				delivery,
				...(issuer ? { issuer } : {}),
				...(audience ? { audience } : {}),
				domainsHash: expectedDomainsHash,
				status: "active",
				driftDiff: null,
				pendingDeclaration: null,
				revision: revision ?? prev.revision,
				generation: doc.generation + 1,
				updatedAt: new Date().toISOString(),
			};
			this.emit("resigned", updated, this.replace(doc, updated));
			return toGrantSummaryDto(updated);
		});
	}

	switchAccount(
		input: Pick<GrantSummaryDto, "provider" | "accountId" | "consumerKind" | "consumerId"> & {
			readonly projectCwd?: string | null;
			readonly scope?: "global" | "project";
			readonly domains?: readonly string[];
			readonly delivery?: PluginSecretDelivery;
			readonly envKeys?: readonly string[];
			readonly revision?: string;
		},
	) {
		return this.mutate((doc) => {
			const provider = canonicalizeProviderId(input.provider);
			const scope = input.scope ?? (input.projectCwd ? "project" : "global");
			const cwd = scope === "project" ? (input.projectCwd?.trim() ?? null) : null;
			if (scope === "project" && !cwd) {
				throw new NshHostError("INVALID_ARGS", "projectCwd is required for project-scoped grants");
			}
			const prev = this.findScopedGrant(doc, { ...input, scope, provider, cwd });
			const now = new Date().toISOString();
			let updated: StoredGrantRecord;
			if (prev) {
				updated = {
					...prev,
					accountId: input.accountId,
					status: prev.status === "paused_domain_drift" ? prev.status : "active",
					generation: doc.generation + 1,
					updatedAt: now,
				};
			} else {
				const sibling = doc.grants.find(
					(g) =>
						g.consumerKind === input.consumerKind &&
						g.consumerId === input.consumerId &&
						g.provider === provider,
				);
				const policy = getTrustedProvider(provider);
				updated = this.buildActiveGrantRecord(doc, {
					accountId: input.accountId,
					provider,
					consumerKind: input.consumerKind,
					consumerId: input.consumerId,
					scope,
					projectCwd: cwd,
					domains: input.domains?.length ? input.domains : (sibling?.domains ?? policy?.allowedDomains ?? []),
					delivery: input.delivery ?? sibling?.delivery ?? policy?.defaultDelivery ?? "env",
					envKeys: input.envKeys?.length ? input.envKeys : (sibling?.envKeys ?? policy?.allowedEnvKeys ?? []),
					...(sibling?.issuer ? { issuer: sibling.issuer } : {}),
					...(sibling?.audience ? { audience: sibling.audience } : {}),
					revision: input.revision ?? sibling?.revision ?? "1",
				});
			}
			const dropProject = (g: StoredGrantRecord) =>
				scope === "global" &&
				g.scope === "project" &&
				g.status === "active" &&
				matches(g, { consumerKind: input.consumerKind, consumerId: input.consumerId }, provider);
			const nextGrants = doc.grants.filter((g) => g.grantId !== updated.grantId && !dropProject(g));
			const generation = this.commit(doc, [...nextGrants, updated]);
			this.emit("account_switched", updated, generation);
			return { grant: toGrantSummaryDto(updated), generation };
		});
	}

	revokeGrants(filter: GrantFilter): Promise<readonly string[]> {
		return this.mutate((doc) => {
			const prov = filter.provider ? canonicalizeProviderId(filter.provider) : undefined;
			const status: PluginGrantStatus = filter.markExpired ? "expired" : "revoked";
			const revoked: StoredGrantRecord[] = [];
			const now = new Date().toISOString();
			const next = doc.grants.map((g) => {
				if (g.status === status || !matches(g, filter, prov)) return g;
				const updated: StoredGrantRecord = { ...g, status, generation: doc.generation + 1, updatedAt: now };
				revoked.push(updated);
				return updated;
			});
			if (revoked.length === 0) return [];
			const gen = this.commit(doc, next);
			for (const g of revoked) this.emit(filter.markExpired ? "expired" : "revoked", g, gen);
			return revoked.map((g) => g.grantId);
		});
	}
}
