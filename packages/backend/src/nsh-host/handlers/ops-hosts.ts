import type { ComputeHostAuthType } from "@gyoungwe/drone-contracts/nsh-protocol";
import type { DirectJobs } from "../../compute/direct-job";
import { privateState } from "../state";
import { type ComputeHost, type NshHostContext, NshHostError, type RpcHandler } from "../types";
import {
	buildSaveHostInput,
	isReservedLocal,
	mapComputeHost,
	type ParsedHostExtras,
	parseHostCreate,
	parseHostUpdate,
	type SharedHostLike,
	validateHostId,
	validateHostScheduler,
} from "./ops-hosts-parse";

export { isReservedLocal, mapComputeHost };

function createAsyncLock() {
	const state = { tail: Promise.resolve() };
	return async <T>(fn: () => Promise<T>): Promise<T> => {
		const prev = state.tail;
		let release = (): void => undefined;
		state.tail = new Promise<void>((resolve) => {
			release = resolve;
		});
		await prev;
		try {
			return await fn();
		} finally {
			release();
		}
	};
}

function hostGuards(
	adapter: () => NonNullable<NshHostContext["backend"]["computeAdapter"]>,
	jobs: DirectJobs,
) {
	const findHost = async (id: string) =>
		(await adapter().getHost?.(id)) ?? (await adapter().listHosts()).find((h) => h.id === id);
	const findConflict = async (address: string, excludeId?: string) => {
		const lower = address.toLowerCase();
		return (await adapter().listHosts()).find(
			(h) => h.id !== excludeId && (h.id.toLowerCase() === lower || h.alias.toLowerCase() === lower),
		);
	};
	const isLocalHost = (h: { id: string; alias: string; kind: string }) =>
		h.kind === "local" || isReservedLocal(h.id) || isReservedLocal(h.alias);
	const isBusyState = (state: string) => state === "running" || state === "queued";
	const hasActiveJobs = async (host: { id: string; alias: string }) => {
		const targets = new Set([host.id, host.alias]);
		if ((await jobs.list()).some((j) => targets.has(j.hostId) && isBusyState(j.state))) return true;
		for (const target of targets) {
			const sched = await adapter().listJobs({ hostId: target });
			if (sched.some((j) => targets.has(j.hostId) && isBusyState(j.state))) return true;
		}
		return false;
	};
	return { findHost, findConflict, isLocalHost, hasActiveJobs };
}

async function syncHostSecrets(ctx: NshHostContext, hostId: string, extras: ParsedHostExtras): Promise<void> {
	const hasSecretOp =
		extras.password !== undefined ||
		extras.clearPassword ||
		extras.passphrase !== undefined ||
		extras.clearPassphrase;
	if (!hasSecretOp) return;
	const vault = ctx.backend.extensionCredentials;
	if (!vault) throw new NshHostError("SERVICE_UNAVAILABLE", "Credential vault unavailable");
	await vault.saveSsh(hostId, {
		password: extras.password,
		clearPassword: extras.clearPassword,
		passphrase: extras.passphrase,
		clearPassphrase: extras.clearPassphrase,
	});
}

type AuthStore = ReturnType<typeof privateState<Record<string, ComputeHostAuthType>>>;
type HostGuards = ReturnType<typeof hostGuards>;

async function enrichHost(
	ctx: NshHostContext,
	authTypes: AuthStore,
	h: SharedHostLike,
): Promise<ComputeHost> {
	const [profile, flagsMap, authMap] = await Promise.all([
		ctx.backend.compute?.getHost(h.id).catch(() => undefined),
		ctx.backend.extensionCredentials?.sshFlags().catch(() => new Map()) ?? Promise.resolve(new Map()),
		authTypes.read().catch(() => ({}) as Record<string, ComputeHostAuthType>),
	]);
	const flags = flagsMap.get(h.id);
	return mapComputeHost(h, {
		identityFile: profile?.identityFile,
		authType: authMap[h.id],
		passwordSet: flags?.passwordSet,
		passphraseSet: flags?.passphraseSet,
	});
}

async function listEnrichedHosts(
	ctx: NshHostContext,
	adapter: () => NonNullable<NshHostContext["backend"]["computeAdapter"]>,
	authTypes: AuthStore,
): Promise<ComputeHost[]> {
	const [hosts, profiles, flagsMap, authMap] = await Promise.all([
		adapter().listHosts(),
		ctx.backend.compute?.listHosts().catch(() => []) ?? Promise.resolve([]),
		ctx.backend.extensionCredentials?.sshFlags().catch(() => new Map()) ?? Promise.resolve(new Map()),
		authTypes.read().catch(() => ({}) as Record<string, ComputeHostAuthType>),
	]);
	const byAlias = new Map(profiles.map((p) => [p.alias, p]));
	return hosts.map((h) => {
		const flags = flagsMap.get(h.id);
		return mapComputeHost(h, {
			identityFile: byAlias.get(h.id)?.identityFile,
			authType: authMap[h.id],
			passwordSet: flags?.passwordSet,
			passphraseSet: flags?.passphraseSet,
		});
	});
}

async function handleUpdateHost(
	ctx: NshHostContext,
	adapter: () => NonNullable<NshHostContext["backend"]["computeAdapter"]>,
	authTypes: AuthStore,
	guards: HostGuards,
	rawId: unknown,
	rawPatch: unknown,
): Promise<ComputeHost> {
	const parsed = parseHostUpdate(rawId, rawPatch);
	const existing = await guards.findHost(parsed.id);
	if (!existing) throw new NshHostError("NOT_FOUND", "Compute host not found");
	if (guards.isLocalHost(existing)) throw new NshHostError("INVALID_ARGS", "Cannot modify local host");
	const displayName = parsed.label ?? (existing.displayName || existing.alias);
	const address = parsed.address ?? existing.alias;
	const scheduler = validateHostScheduler(parsed.scheduler, existing.kind === "scheduler" ? "slurm" : "ssh");
	if (address !== existing.alias) {
		if (await guards.findConflict(address, existing.id))
			throw new NshHostError("CONFLICT", "Host address already exists");
		if (await guards.hasActiveJobs(existing))
			throw new NshHostError("CONFLICT", "Cannot change address of host with active jobs");
	}
	const kind = scheduler === "slurm" ? "scheduler" : "ssh";
	const renaming = address !== existing.alias;
	const prevProfile = renaming
		? await ctx.backend.compute?.getHost(existing.id).catch(() => undefined)
		: undefined;
	const mergedExtras: ParsedHostExtras = renaming
		? {
				...parsed.extras,
				hostname: parsed.extras.hostname ?? existing.endpoint,
				port: parsed.extras.port ?? existing.port,
				username: parsed.extras.username ?? existing.user,
				identityFile: parsed.extras.identityFile ?? prevProfile?.identityFile,
				defaultRemoteDir: parsed.extras.defaultRemoteDir ?? existing.workspaceRoot,
			}
		: parsed.extras;
	const saved = await adapter().saveHost(buildSaveHostInput(address, displayName, kind, mergedExtras));
	if (renaming) {
		await ctx.backend.extensionCredentials?.renameSsh(existing.id, address);
		await authTypes.update((m) => {
			const { [existing.id]: prevAuth, ...rest } = m;
			return prevAuth ? { ...rest, [address]: prevAuth } : rest;
		});
		await adapter().removeHost(existing.id);
	}
	await syncHostSecrets(ctx, address, parsed.extras);
	if (parsed.extras.authType) {
		const nextAuth = parsed.extras.authType;
		await authTypes.update((m) => ({ ...m, [address]: nextAuth }));
	}
	return await enrichHost(ctx, authTypes, saved);
}

export function createHostCrudOps(
	ctx: NshHostContext,
	adapter: () => NonNullable<NshHostContext["backend"]["computeAdapter"]>,
	jobs: DirectJobs,
): Record<string, RpcHandler> {
	const withHostLock = createAsyncLock();
	const authTypes = privateState<Record<string, ComputeHostAuthType>>(ctx, "compute-host-auth", () => ({}));
	const guards = hostGuards(adapter, jobs);
	return {
		"ops.listHosts": () => listEnrichedHosts(ctx, adapter, authTypes),
		"ops.addHost": async (rawInput): Promise<ComputeHost> => {
			const { address, displayName, scheduler, extras } = parseHostCreate(rawInput);
			return withHostLock(async () => {
				if (await guards.findConflict(address))
					throw new NshHostError("CONFLICT", "Host address already exists");
				const kind = scheduler === "slurm" ? "scheduler" : "ssh";
				const saved = await adapter().saveHost(buildSaveHostInput(address, displayName, kind, extras));
				try {
					await ctx.backend.extensionCredentials?.clearSsh(address);
					await syncHostSecrets(ctx, address, extras);
				} catch (error) {
					await adapter()
						.removeHost(address)
						.catch(() => undefined);
					throw error;
				}
				if (extras.authType) {
					const nextAuth = extras.authType;
					await authTypes.update((m) => ({ ...m, [address]: nextAuth }));
				}
				return await enrichHost(ctx, authTypes, saved);
			});
		},
		"ops.updateHost": (rawId, rawPatch) =>
			withHostLock(() => handleUpdateHost(ctx, adapter, authTypes, guards, rawId, rawPatch)),
		"ops.deleteHost": async (rawId): Promise<{ deleted: true }> => {
			const id = validateHostId(rawId);
			if (isReservedLocal(id)) throw new NshHostError("INVALID_ARGS", "Cannot delete local host");
			return withHostLock(async () => {
				const existing = await guards.findHost(id);
				if (!existing) throw new NshHostError("NOT_FOUND", "Compute host not found");
				if (guards.isLocalHost(existing)) throw new NshHostError("INVALID_ARGS", "Cannot delete local host");
				if (await guards.hasActiveJobs(existing))
					throw new NshHostError("CONFLICT", "Cannot delete host with active jobs");
				await adapter().removeHost(existing.id);
				await ctx.backend.extensionCredentials?.clearSsh(existing.id);
				await authTypes.update((m) => {
					const { [existing.id]: _removed, ...rest } = m;
					return rest;
				});
				return { deleted: true };
			});
		},
	};
}
