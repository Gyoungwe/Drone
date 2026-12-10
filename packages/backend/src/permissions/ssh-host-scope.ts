import { isIP } from "node:net";

export interface SshHostTarget {
	readonly host: string;
	readonly username?: string;
	readonly port?: number;
}

function parsePort(value: string | undefined): number | undefined {
	if (value === undefined) return undefined;
	if (!/^\d+$/u.test(value)) return Number.NaN;
	const port = Number(value);
	return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : Number.NaN;
}

function unquote(value: string): string | undefined {
	const first = value[0];
	const last = value.at(-1);
	const quoted = first === "'" || first === '"';
	if (!quoted && last !== "'" && last !== '"') return value;
	if (!quoted || first !== last) return undefined;
	return value.slice(1, -1);
}

function parseHostMetadata(value: string): SshHostTarget | undefined {
	const lines = value
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter(Boolean);
	if (!value.trim()) return undefined;
	const hasMetadata = lines.some((line) => /^(?:Host|User|Username|Port)\s*:/iu.test(line));
	if (!hasMetadata) {
		if (lines.length !== 1 || /[\r\n]/u.test(value)) return undefined;
		const host = unquote(lines[0] ?? "");
		return host ? { host } : undefined;
	}

	let host: string | undefined;
	let username: string | undefined;
	let port: number | undefined;
	for (const line of lines) {
		const match = /^(Host|User|Username|Port)\s*:\s*(.*?)\s*$/iu.exec(line);
		if (!match) return undefined;
		const field = match[1]?.toLowerCase();
		const fieldValue = match[2] ?? "";
		if (!fieldValue) return undefined;
		if (field === "host") {
			if (host !== undefined) return undefined;
			host = unquote(fieldValue);
		} else if (field === "user" || field === "username") {
			if (username !== undefined) return undefined;
			username = unquote(fieldValue);
		} else {
			if (port !== undefined) return undefined;
			port = parsePort(fieldValue);
		}
	}
	return host
		? { host, ...(username ? { username } : {}), ...(port !== undefined ? { port } : {}) }
		: undefined;
}

function targetFromInput(input: SshHostTarget | string): SshHostTarget | undefined {
	const parsed = parseHostMetadata(typeof input === "string" ? input : input.host);
	if (!parsed || typeof input === "string") return parsed;
	const username = input.username?.trim();
	if (input.username !== undefined && !username) return undefined;
	if (username && parsed.username && username !== parsed.username) return undefined;
	if (input.port !== undefined && parsed.port !== undefined && input.port !== parsed.port) return undefined;
	const effectiveUsername = username ?? parsed.username;
	const effectivePort = input.port ?? parsed.port;
	return {
		host: parsed.host,
		...(effectiveUsername ? { username: effectiveUsername } : {}),
		...(effectivePort !== undefined ? { port: effectivePort } : {}),
	};
}

function splitUser(
	raw: string,
	requestedUser: string | undefined,
): { host: string; username?: string } | undefined {
	const at = raw.indexOf("@");
	if (at < 0) return { host: raw, ...(requestedUser ? { username: requestedUser } : {}) };
	if (raw.includes("@", at + 1)) return undefined;
	const embeddedUser = raw.slice(0, at);
	const host = raw.slice(at + 1);
	if (!embeddedUser || !host || (requestedUser && requestedUser !== embeddedUser)) return undefined;
	return { host, username: requestedUser ?? embeddedUser };
}

function splitHostPort(raw: string): { host: string; port?: number } | undefined {
	if (raw.startsWith("[")) {
		const match = /^\[([^\]]+)\](?::(.*))?$/u.exec(raw);
		const host = match?.[1] ?? "";
		if (!match || isIP(host) !== 6) return undefined;
		const port = parsePort(match[2]);
		if (match[2] !== undefined && !isValidPort(port)) return undefined;
		return { host, ...(port !== undefined ? { port } : {}) };
	}
	if (!raw.includes(":") || isIP(raw) === 6) return { host: raw };
	const parts = raw.split(":");
	if (parts.length !== 2) return undefined;
	const host = parts[0] ?? "";
	const port = parsePort(parts[1]);
	if (!host || !isValidPort(port)) return undefined;
	return { host, port };
}

function isValidPort(port: number | undefined): port is number {
	return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535;
}

function normalizeHost(host: string): string | undefined {
	if (isIP(host) === 6) return host.toLowerCase();
	const normalized = host.toLowerCase().replace(/\.$/u, "");
	if (!normalized || normalized.length > 253) return undefined;
	const labels = normalized.split(".");
	return labels.every((label) => label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label))
		? normalized
		: undefined;
}

/** Normalize an SSH target into a user/host/port key suitable for session-scoped consent. */
export function normalizeSshHostTarget(input: SshHostTarget | string): string | undefined {
	const target = targetFromInput(input);
	if (!target) return undefined;
	const raw = target.host.replace(/^ssh:\/\//iu, "");
	if (!raw || /\s/u.test(raw) || hasControlCharacter(raw)) return undefined;
	const splitUserTarget = splitUser(raw, target.username?.trim());
	if (!splitUserTarget) return undefined;
	const splitHostTarget = splitHostPort(splitUserTarget.host);
	if (!splitHostTarget) return undefined;
	const host = normalizeHost(splitHostTarget.host);
	if (!host) return undefined;
	const username = splitUserTarget.username;
	if (username && (username.length > 253 || username.startsWith("-") || !/^[A-Za-z0-9._-]+$/u.test(username)))
		return undefined;
	if (target.port !== undefined && (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535))
		return undefined;
	if (target.port !== undefined && splitHostTarget.port !== undefined && target.port !== splitHostTarget.port)
		return undefined;
	const port = target.port ?? splitHostTarget.port ?? 22;
	return `${username ? `${username}@` : ""}${host}:${port}`;
}

function hasControlCharacter(value: string): boolean {
	return [...value].some((character) => {
		const code = character.charCodeAt(0);
		return code < 0x20 || code === 0x7f;
	});
}

export function sshRoutineSessionKey(target: string): string {
	return `ssh:${target}:routine`;
}
