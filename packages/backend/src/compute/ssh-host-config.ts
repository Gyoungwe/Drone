import { createHash, createHmac } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { HostProfile } from "@drone/compute";
import type { ComputeSshConfigHost } from "@drone/shared";
import { JsonStore } from "../json-store";
import { hasAsciiControlChars as hasControlChar } from "../services/skill-url-parse";
import { droneDir } from "../storage/drone-dir";
import { ComputeTransportError } from "./compute-operation-lifetime";
import { type DefaultComputeExecutorOptions, expandHome } from "./runner-helpers";

/** 设置 › 高级 › SSH 主机里登记的远程主机（来自计算主机登记表） */
export interface SshHostEntry {
	alias: string;
	displayName: string;
	kind: string;
	platform?: string;
	status?: string;
	workspaceRoot?: string;
	projectDefault?: boolean;
	projectRemoteDir?: string;
}

interface SshConfigValues {
	hostName?: string;
	user?: string;
	port?: number;
	identityFile?: string;
	proxyJump?: string[];
}

function globMatches(pattern: string, value: string): boolean {
	const escaped = pattern
		.replaceAll(/[.+^${}()|[\]\\]/gu, "\\$&")
		.replaceAll("*", ".*")
		.replaceAll("?", ".");
	return new RegExp(`^${escaped}$`, "u").test(value);
}

async function readSshLines(path: string): Promise<string[]> {
	try {
		return sshLines(await readFile(expandHome(path), "utf8"));
	} catch {
		return [];
	}
}

export function sshLines(raw: string): string[] {
	return raw
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => line && !line.startsWith("#"));
}

export async function readSshConfig(path: string | undefined, alias: string): Promise<SshConfigValues> {
	const result: SshConfigValues = {};
	let active = false;
	for (const line of await readSshLines(path ?? join(homedir(), ".ssh", "config"))) {
		const match = /^([^\s]+)\s+(.*?)\s*$/u.exec(line);
		if (!match) continue;
		const key = match[1];
		const value = match[2];
		if (!key || value === undefined) continue;
		const normalizedKey = key.toLowerCase();
		if (normalizedKey === "host") {
			active = value.split(/\s+/u).some((pattern) => !pattern.startsWith("!") && globMatches(pattern, alias));
			continue;
		}
		if (!active) continue;
		switch (normalizedKey) {
			case "hostname":
				if (!result.hostName) result.hostName = value;
				break;
			case "user":
				if (!result.user) result.user = value;
				break;
			case "port":
				if (!result.port && /^\d+$/u.test(value)) result.port = Number(value);
				break;
			case "identityfile":
				if (!result.identityFile) result.identityFile = expandHome(value.replaceAll(/^"|"$/gu, ""));
				break;
			case "proxyjump":
				if (!result.proxyJump && value !== "none")
					result.proxyJump = value
						.split(",")
						.map((entry) => entry.trim())
						.filter(Boolean);
				break;
		}
	}
	return result;
}

function isInsideDir(baseDir: string, candidate: string): boolean {
	const rel = relative(baseDir, candidate);
	return (
		Boolean(rel) && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel)
	);
}

export function resolveIdentityFile(path: string): string {
	if (!path || (!path.startsWith("~/") && !isAbsolute(path)))
		throw new ComputeTransportError("unsafe-key-path", "IdentityFile must be inside ~/.ssh");
	const sshDir = resolve(join(homedir(), ".ssh"));
	const expanded = resolve(expandHome(path));
	if (!isInsideDir(sshDir, expanded))
		throw new ComputeTransportError("unsafe-key-path", "IdentityFile must be inside ~/.ssh");
	let realSshDir = sshDir;
	try {
		realSshDir = realpathSync(sshDir);
	} catch {
		return expanded;
	}
	try {
		const info = lstatSync(expanded);
		if (info.isSymbolicLink() || !info.isFile())
			throw new ComputeTransportError("unsafe-key-path", "IdentityFile must be a regular file inside ~/.ssh");
		if (!isInsideDir(realSshDir, realpathSync(expanded)))
			throw new ComputeTransportError("unsafe-key-path", "IdentityFile must be inside ~/.ssh");
	} catch (error) {
		if (error instanceof ComputeTransportError) throw error;
		if ((error as NodeJS.ErrnoException).code !== "ENOENT")
			throw new ComputeTransportError("unsafe-key-path", "IdentityFile cannot be validated");
		let anc = dirname(expanded);
		while (anc && anc !== dirname(anc) && isInsideDir(sshDir, anc)) {
			try {
				if (lstatSync(anc).isSymbolicLink() || !isInsideDir(realSshDir, realpathSync(anc)))
					throw new ComputeTransportError("unsafe-key-path", "IdentityFile must be inside ~/.ssh");
				break;
			} catch (ancErr) {
				if (ancErr instanceof ComputeTransportError) throw ancErr;
				if ((ancErr as NodeJS.ErrnoException).code !== "ENOENT")
					throw new ComputeTransportError("unsafe-key-path", "IdentityFile cannot be validated");
				anc = dirname(anc);
			}
		}
	}
	return expanded;
}

const SSH_CREDENTIAL_PATTERN = /(?:token|password|secret|private[_-]?key)\s*[=:]/iu;

export function isSafeSshToken(value: string, allowAt = false): boolean {
	if (!value || value.length > 253 || value.startsWith("-") || /\s/u.test(value) || hasControlChar(value))
		return false;
	if (!allowAt && value.includes("@")) return false;
	if (SSH_CREDENTIAL_PATTERN.test(value)) return false;
	if (allowAt && value.includes("@")) {
		const parts = value.split("@");
		if (parts.length !== 2 || !parts[0] || !parts[1] || parts[0].startsWith("-") || parts[1].startsWith("-"))
			return false;
	}
	return true;
}

/** Append validated `-p`, `-l`, `-i`, `-J` flags from a `HostProfile` onto an OpenSSH argument vector. */
export function strictSshOptions(droneKnownHosts: string): string[] {
	if (!droneKnownHosts || hasControlChar(droneKnownHosts) || droneKnownHosts.includes('"'))
		throw new Error("Invalid known_hosts path");
	return [
		"StrictHostKeyChecking=yes",
		"UpdateHostKeys=no",
		"GlobalKnownHostsFile=none",
		"KnownHostsCommand=none",
		"VerifyHostKeyDNS=no",
		"ControlMaster=no",
		"ControlPath=none",
		`UserKnownHostsFile=${JSON.stringify(droneKnownHosts)}`,
	].flatMap((option) => ["-o", option]);
}

export function appendOpenSshHostArgs(
	args: string[],
	profile: HostProfile,
	options: { includeUserFlag?: boolean } = {},
): void {
	if (profile.port !== undefined) {
		if (!Number.isInteger(profile.port) || profile.port < 1 || profile.port > 65_535)
			throw new Error(`Invalid SSH port for ${profile.alias}`);
		args.push("-p", String(profile.port));
	}
	if (options.includeUserFlag && profile.username !== undefined) {
		const user = profile.username.trim();
		if (!isSafeSshToken(user)) throw new Error(`Invalid SSH username for ${profile.alias}`);
		args.push("-l", user);
	}
	if (profile.identityFile !== undefined) {
		const rawKey = profile.identityFile.trim();
		if (!rawKey || rawKey.startsWith("-") || hasControlChar(rawKey))
			throw new Error(`Invalid SSH identityFile for ${profile.alias}`);
		args.push("-i", resolveIdentityFile(rawKey));
	}
	if (profile.jumpHosts?.length) {
		const hops = profile.jumpHosts.flatMap((entry) => entry.split(",")).map((hop) => hop.trim());
		if (hops.length === 0 || hops.some((hop) => !isSafeSshToken(hop, true)))
			throw new Error(`Invalid SSH jumpHosts for ${profile.alias}`);
		args.push("-J", hops.join(","));
	}
}

/** Read public host aliases from `~/.ssh/config` (never opens private keys; exported for desktop reuse). */
export async function readSshConfigHosts(home = homedir()): Promise<ComputeSshConfigHost[]> {
	const lines = await readSshLines(join(home, ".ssh", "config"));
	const entries = new Map<string, Omit<ComputeSshConfigHost, "source">>();
	let aliases: string[] = [];
	const words = (v: string) =>
		(v.match(/(?:[^\s"]+|"[^"]*")+/gu) ?? []).map((s) => s.replaceAll(/^"|"$/gu, "")).filter(Boolean);
	for (const line of lines) {
		const match = /^([A-Za-z][A-Za-z0-9_-]*)\s+(.+?)\s*$/u.exec(line);
		if (!match) continue;
		const key = match[1]?.toLowerCase();
		const value = match[2]?.replace(/\s+#.*$/u, "").trim();
		if (!key || !value) continue;
		if (key === "host") {
			aliases = words(value)
				.filter((v) => v.length > 0 && !/[*!?]/u.test(v) && !v.startsWith("!"))
				.slice(0, 256);
			for (const alias of aliases) {
				if (!entries.has(alias)) entries.set(alias, { alias, identityFiles: [] });
			}
			continue;
		}
		for (const alias of aliases) {
			const entry = entries.get(alias);
			if (!entry) continue;
			if (key === "hostname" && !entry.hostname) entry.hostname = words(value)[0];
			else if (key === "port" && !entry.port) {
				const port = Number(words(value)[0]);
				if (Number.isInteger(port) && port >= 1 && port <= 65_535) entry.port = port;
			} else if (key === "user" && !entry.user) entry.user = words(value)[0];
			else if (key === "identityfile") {
				const id = words(value)[0];
				if (id && !entry.identityFiles.includes(id))
					entry.identityFiles = [...entry.identityFiles, id].slice(0, 8);
			} else if (key === "proxyjump" && !entry.proxyJump) entry.proxyJump = value;
		}
	}
	return [...entries.values()]
		.slice(0, 256)
		.sort((a, b) => a.alias.localeCompare(b.alias, undefined, { sensitivity: "base" }))
		.map((entry) => ({ ...entry, source: "ssh-config" as const }));
}

const SAFE_HOST_KEY_ALGORITHMS = new Set([
	"ssh-ed25519",
	"ecdsa-sha2-nistp256",
	"ecdsa-sha2-nistp384",
	"ecdsa-sha2-nistp521",
	"rsa-sha2-256",
	"rsa-sha2-512",
]);

function sshKeyAlgorithm(key: Buffer): string {
	if (key.byteLength < 4) return "unknown";
	const size = key.readUInt32BE(0);
	if (size <= 0 || size > key.byteLength - 4) return "unknown";
	return key.subarray(4, 4 + size).toString("ascii");
}

function hostFingerprint(key: Buffer): string {
	return `SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/u, "")}`;
}

interface KnownHostRecord {
	readonly hosts: readonly string[];
	readonly key: string;
	readonly marker?: string;
}

async function readKnownHosts(path: string): Promise<KnownHostRecord[]> {
	const records: KnownHostRecord[] = [];
	for (const line of await readSshLines(path)) {
		const fields = line.split(/\s+/u);
		const offset = fields[0]?.startsWith("@") ? 1 : 0;
		const [hosts, algorithm, key] = fields.slice(offset, offset + 3);
		if (hosts && algorithm && key)
			records.push({ hosts: hosts.split(","), key, marker: offset ? fields[0] : undefined });
	}
	return records;
}

function hashedHostMatches(token: string, host: string): boolean {
	const match = /^\|1\|([^|]+)\|([^|]+)$/u.exec(token);
	if (!match) return false;
	try {
		const saltText = match[1];
		const expectedText = match[2];
		if (!saltText || !expectedText) return false;
		const salt = Buffer.from(saltText, "base64");
		const expected = Buffer.from(expectedText, "base64");
		const actual = createHmac("sha1", salt).update(host).digest();
		return actual.byteLength === expected.byteLength && actual.equals(expected);
	} catch {
		return false;
	}
}

function knownHostMatches(token: string, host: string, port: number): boolean {
	const target = port === 22 ? host : `[${host}]:${port}`;
	if (token.startsWith("|1|")) return hashedHostMatches(token, target);
	return token === target || globMatches(token, target);
}

export class HostKeyPolicy {
	constructor(
		private readonly options: DefaultComputeExecutorOptions,
		private readonly agentDir: string,
	) {}

	private get dronePath(): string {
		return expandHome(this.options.knownHostsPath ?? join(droneDir(this.agentDir), "compute", "known_hosts"));
	}

	async pinned(host: HostProfile) {
		const port = host.port ?? 22;
		const records = await readKnownHosts(this.dronePath);
		return records.some(
			(record) => !record.marker && record.hosts.some((token) => knownHostMatches(token, host.host, port)),
		);
	}

	async verify(host: HostProfile, key: Buffer): Promise<boolean> {
		const algorithm = sshKeyAlgorithm(key);
		if (!SAFE_HOST_KEY_ALGORITHMS.has(algorithm))
			throw new ComputeTransportError(
				"host-key-algorithm",
				`Host key algorithm is not allowed: ${algorithm}`,
			);
		const encoded = key.toString("base64");
		const actual = hostFingerprint(key);
		if (host.hostKeyFingerprint && host.hostKeyFingerprint !== actual)
			throw new ComputeTransportError("host-key-changed", `Host key fingerprint changed for ${host.alias}`);
		const port = host.port ?? 22;
		const records = await readKnownHosts(this.dronePath);
		const matches = records.filter((record) =>
			record.hosts.some((token) => knownHostMatches(token, host.host, port)),
		);
		if (matches.some((record) => record.marker === "@revoked" && record.key === encoded))
			throw new ComputeTransportError("host-key-revoked", `Host key is revoked for ${host.alias}`);
		if (matches.length) {
			if (matches.some((record) => record.key === encoded)) return true;
			throw new ComputeTransportError("host-key-changed", `Host key changed for ${host.alias}`);
		}
		if (!this.options.onUnknownHostKey)
			throw new ComputeTransportError("unknown-host-key", `Unknown host key for ${host.alias}`);
		if (
			!(await this.options.onUnknownHostKey({
				alias: host.alias,
				host: host.host,
				port,
				algorithm,
				fingerprint: actual,
				knownHostsPath: this.dronePath,
			}))
		)
			throw new ComputeTransportError(
				"unknown-host-key-rejected",
				`Host key was not accepted for ${host.alias}`,
			);
		await this.persist(host, port, algorithm, encoded);
		return true;
	}

	private async persist(host: HostProfile, port: number, algorithm: string, encoded: string): Promise<void> {
		const store = new JsonStore<string>({
			path: this.dronePath,
			storageId: "agent-compute-root",
			mode: 0o600,
			parse: (value) => value,
			serialize: (value) => value,
			defaultValue: () => "",
		});
		const marker = port === 22 ? host.host : `[${host.host}]:${port}`;
		const row = `${marker} ${algorithm} ${encoded}`;
		await store.update((existing) => {
			const previous = sshLines(existing).find((line) => line.split(/\s+/u)[0] === marker);
			if (previous && previous !== row)
				throw new ComputeTransportError("host-key-changed", "Host key changed");
			return previous ? existing.trimEnd() : [existing.trimEnd(), row].filter(Boolean).join("\n");
		});
		if (!sshLines(await store.readStrict()).includes(row)) throw Error("Host key not saved");
	}
}
