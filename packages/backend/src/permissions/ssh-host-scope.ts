import { isIP } from "node:net";

export interface SshHostTarget {
	readonly host: string;
	readonly username?: string;
	readonly port?: number;
}

function targetFromHostMetadata(value: string): SshHostTarget {
	const host = /^\s*Host:\s*(.+?)\s*$/imu.exec(value)?.[1] ?? value;
	const username = /^\s*(?:User|Username):\s*(.+?)\s*$/imu.exec(value)?.[1];
	const portText = /^\s*Port:\s*(.+?)\s*$/imu.exec(value)?.[1];
	return {
		host: host.trim().replaceAll(/^['"]|['"]$/gu, ""),
		...(username ? { username: username.trim() } : {}),
		...(portText ? { port: parsePort(portText.trim()) } : {}),
	};
}

function parsePort(value: string | undefined): number | undefined {
	if (value === undefined) return undefined;
	if (!/^\d+$/u.test(value)) return Number.NaN;
	const port = Number(value);
	return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : Number.NaN;
}

/** Normalize an SSH target into a user/host/port key suitable for session-scoped consent. */
export function normalizeSshHostTarget(input: SshHostTarget | string): string | undefined {
	const parsed = targetFromHostMetadata(typeof input === "string" ? input : input.host);
	const target =
		typeof input === "string"
			? parsed
			: {
					host: parsed.host,
					username: input.username ?? parsed.username,
					port: input.port ?? parsed.port,
				};
	let raw = target.host.replace(/^ssh:\/\//iu, "");
	if (!raw || /\s/u.test(raw) || hasControlCharacter(raw)) return undefined;
	let username = target.username?.trim();
	const at = raw.lastIndexOf("@");
	if (!username && at >= 0) username = raw.slice(0, at);
	if (at >= 0) raw = raw.slice(at + 1);
	if (username && !/^[A-Za-z0-9._-]+$/u.test(username)) return undefined;

	let host = raw;
	let port = target.port;
	if (raw.startsWith("[")) {
		const bracketed = /^\[([^\]]+)\](?::(\d+))?$/u.exec(raw);
		if (!bracketed) return undefined;
		host = bracketed[1] ?? "";
		if (isIP(host) !== 6) return undefined;
		port ??= parsePort(bracketed[2]);
	} else if (raw.includes(":")) {
		if (isIP(raw) !== 6) {
			const parts = raw.split(":");
			if (parts.length !== 2) return undefined;
			host = parts[0] ?? "";
			port ??= parsePort(parts[1]);
		}
	}
	if (!host || (!/^[A-Za-z0-9.-]+$/u.test(host) && isIP(host) === 0)) return undefined;
	if (typeof port === "number" && (!Number.isInteger(port) || port < 1 || port > 65535)) return undefined;
	const normalizedPort = port ?? 22;
	return `${username ? `${username}@` : ""}${host.toLowerCase()}:${normalizedPort}`;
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
