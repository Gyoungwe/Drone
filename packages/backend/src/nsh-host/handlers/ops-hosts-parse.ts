import type { ComputeHostInput } from "@drone/shared";
import { validateRemoteDirPath } from "@drone/shared";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import type { ComputeHostAuthType } from "@gyoungwe/drone-contracts/nsh-protocol";
import { isSafeSshToken, resolveIdentityFile } from "../../compute/ssh-host-config";
import { type ComputeHost, NshHostError } from "../types";

const HOST_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const HOST_ADDRESS_RE = /^[a-zA-Z0-9._-]{1,64}$/;
export const isReservedLocal = (value: string) => value.trim().toLowerCase() === "local";

export function validateHostId(raw: unknown): string {
	if (typeof raw !== "string" || hasControlChar(raw) || /\s/u.test(raw))
		throw new NshHostError("INVALID_ARGS", "Invalid host id");
	if (!raw || raw === "." || raw === ".." || raw.startsWith("-") || !HOST_ID_RE.test(raw))
		throw new NshHostError("INVALID_ARGS", "Invalid host id");
	return raw;
}

function validateHostLabel(raw: unknown): string {
	if (typeof raw !== "string" || hasControlChar(raw))
		throw new NshHostError("INVALID_ARGS", "Invalid host label");
	const label = raw.trim();
	if (!label || label.length > 120) throw new NshHostError("INVALID_ARGS", "Invalid host label");
	return label;
}

function validateHostAddress(raw: unknown): string {
	if (typeof raw !== "string" || hasControlChar(raw) || /\s/u.test(raw))
		throw new NshHostError("INVALID_ARGS", "Invalid host address");
	if (!raw || raw === "." || raw === ".." || raw.startsWith("-") || !HOST_ADDRESS_RE.test(raw))
		throw new NshHostError("INVALID_ARGS", "Invalid host address");
	return raw;
}

export function validateHostScheduler(raw: unknown, fallback: "slurm" | "ssh"): "slurm" | "ssh" {
	if (raw === undefined) return fallback;
	if (raw === "slurm" || raw === "ssh") return raw;
	throw new NshHostError("INVALID_ARGS", "Invalid host scheduler");
}

function validateAuthType(raw: unknown): ComputeHostAuthType | undefined {
	if (raw === undefined) return undefined;
	if (raw === "key" || raw === "password" || raw === "ssh-config") return raw;
	throw new NshHostError("INVALID_ARGS", "Invalid host authType");
}

function validateOptionalToken(raw: unknown, field: string): string | undefined {
	if (raw === undefined || raw === "") return undefined;
	if (typeof raw !== "string" || !isSafeSshToken(raw.trim()))
		throw new NshHostError("INVALID_ARGS", `Invalid host ${field}`);
	return raw.trim();
}

function validateOptionalPort(raw: unknown): number | undefined {
	if (raw === undefined || raw === null || raw === "") return undefined;
	const n = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isInteger(n) || n < 1 || n > 65_535)
		throw new NshHostError("INVALID_ARGS", "Invalid host port");
	return n;
}

function validateOptionalIdentityFile(raw: unknown): string | undefined {
	if (raw === undefined || raw === "") return undefined;
	if (typeof raw !== "string" || hasControlChar(raw) || raw.trim().startsWith("-"))
		throw new NshHostError("INVALID_ARGS", "Invalid identityFile");
	try {
		resolveIdentityFile(raw.trim());
	} catch {
		throw new NshHostError("INVALID_ARGS", "IdentityFile must be inside ~/.ssh");
	}
	return raw.trim();
}

function validateOptionalRemoteDir(raw: unknown): string | undefined {
	if (raw === undefined || raw === "") return undefined;
	try {
		return validateRemoteDirPath(raw);
	} catch (error) {
		throw new NshHostError(
			"INVALID_ARGS",
			error instanceof Error ? error.message : "Invalid defaultRemoteDir",
		);
	}
}

function validateOptionalSecret(raw: unknown, field: string): string | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw !== "string" || raw.length === 0 || raw.length > 4096 || raw.includes("\0"))
		throw new NshHostError("INVALID_ARGS", `Invalid host ${field}`);
	return raw;
}

export interface ParsedHostExtras {
	readonly hostname?: string;
	readonly port?: number;
	readonly username?: string;
	readonly authType?: ComputeHostAuthType;
	readonly identityFile?: string;
	readonly password?: string;
	readonly clearPassword?: boolean;
	readonly passphrase?: string;
	readonly clearPassphrase?: boolean;
	readonly defaultRemoteDir?: string;
}

function parseHostExtras(input: Record<string, unknown>): ParsedHostExtras {
	const hostname = validateOptionalToken(input.hostname, "hostname");
	if (hostname && isReservedLocal(hostname))
		throw new NshHostError("INVALID_ARGS", "Cannot use reserved local hostname");
	return {
		hostname,
		port: validateOptionalPort(input.port),
		username: validateOptionalToken(input.username, "username"),
		authType: validateAuthType(input.authType),
		identityFile: validateOptionalIdentityFile(input.identityFile),
		password: validateOptionalSecret(input.password, "password"),
		clearPassword: input.clearPassword === true,
		passphrase: validateOptionalSecret(input.passphrase, "passphrase"),
		clearPassphrase: input.clearPassphrase === true,
		defaultRemoteDir: validateOptionalRemoteDir(input.defaultRemoteDir),
	};
}

export function parseHostCreate(rawInput: unknown) {
	if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput))
		throw new NshHostError("INVALID_ARGS", "Host payload is required");
	const input = rawInput as Record<string, unknown>;
	const address = validateHostAddress(input.alias ?? input.address);
	if (isReservedLocal(address)) throw new NshHostError("INVALID_ARGS", "Cannot add reserved local host");
	return {
		address,
		displayName: validateHostLabel(input.label),
		scheduler: validateHostScheduler(input.scheduler, "ssh"),
		extras: parseHostExtras(input),
	};
}

export function parseHostUpdate(rawId: unknown, rawPatch: unknown) {
	const id = validateHostId(rawId);
	if (isReservedLocal(id)) throw new NshHostError("INVALID_ARGS", "Cannot modify local host");
	if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch))
		throw new NshHostError("INVALID_ARGS", "Host update payload is required");
	const patch = rawPatch as Record<string, unknown>;
	const label = patch.label !== undefined ? validateHostLabel(patch.label) : undefined;
	const rawAddr = patch.alias !== undefined ? patch.alias : patch.address;
	const address = rawAddr !== undefined ? validateHostAddress(rawAddr) : undefined;
	if (address !== undefined && isReservedLocal(address))
		throw new NshHostError("INVALID_ARGS", "Cannot use reserved local address");
	return { id, label, address, scheduler: patch.scheduler, extras: parseHostExtras(patch) };
}

export function buildSaveHostInput(
	alias: string,
	displayName: string,
	kind: "ssh" | "scheduler",
	extras: ParsedHostExtras,
): ComputeHostInput {
	return {
		alias,
		displayName,
		kind,
		...(extras.hostname ? { endpoint: extras.hostname } : {}),
		...(extras.port !== undefined ? { port: extras.port } : {}),
		...(extras.username ? { user: extras.username } : {}),
		...(extras.identityFile ? { identityFile: extras.identityFile } : {}),
		...(extras.defaultRemoteDir ? { workspaceRoot: extras.defaultRemoteDir } : {}),
	};
}

export interface SharedHostLike {
	id: string;
	displayName: string;
	alias: string;
	kind: string;
	endpoint?: string;
	port?: number;
	user?: string;
	workspaceRoot?: string;
	health: { status: string };
}

export function mapComputeHost(
	h: SharedHostLike,
	extra?: {
		readonly identityFile?: string;
		readonly authType?: ComputeHostAuthType;
		readonly passwordSet?: boolean;
		readonly passphraseSet?: boolean;
	},
): ComputeHost {
	const passwordSet = extra?.passwordSet ?? false;
	const passphraseSet = extra?.passphraseSet ?? false;
	const inferredAuth: ComputeHostAuthType | undefined =
		extra?.authType ?? (passwordSet ? "password" : extra?.identityFile ? "key" : undefined);
	return {
		id: h.id,
		label: h.displayName || h.alias,
		address: h.alias,
		scheduler: h.kind === "scheduler" ? "slurm" : "ssh",
		online: h.health.status === "healthy" || h.health.status === "online",
		cpuUsage: 0,
		memUsage: 0,
		...(h.endpoint ? { hostname: h.endpoint } : {}),
		...(h.port !== undefined ? { port: h.port } : {}),
		...(h.user ? { username: h.user } : {}),
		...(inferredAuth ? { authType: inferredAuth } : {}),
		...(extra?.identityFile ? { identityFile: extra.identityFile } : {}),
		...(passwordSet ? { passwordSet: true } : {}),
		...(passphraseSet ? { passphraseSet: true } : {}),
		...(h.workspaceRoot ? { defaultRemoteDir: h.workspaceRoot } : {}),
	};
}
