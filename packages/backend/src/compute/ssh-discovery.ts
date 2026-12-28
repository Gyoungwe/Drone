import { lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
	LocalSshConfigHost,
	LocalSshDiscovery,
	LocalSshKeyInfo,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { hasAsciiControlChars } from "../services/skill-url-parse";
import { readSshConfigHosts } from "./ssh-host-config";

const IGNORED_SSH_FILES = new Set([
	"config",
	"known_hosts",
	"known_hosts.old",
	"authorized_keys",
	"authorized_keys2",
	"environment",
	"rc",
]);
const PRIVATE_KEY_NAME_RE = /^(?:id_[A-Za-z0-9._-]+|[^/]+\.(?:pem|key))$/u;
const MAX_KEYS = 128;

function isSafeKeyFilename(name: string): boolean {
	if (!name || name.startsWith(".") || name.startsWith("-") || name.endsWith(".pub") || name.endsWith(".bak"))
		return false;
	if (IGNORED_SSH_FILES.has(name.toLowerCase())) return false;
	if (/\s/u.test(name) || hasAsciiControlChars(name)) return false;
	return true;
}

async function isRegularNonSymlinkFile(fullPath: string): Promise<boolean> {
	try {
		const info = await lstat(fullPath);
		return !info.isSymbolicLink() && info.isFile();
	} catch {
		return false;
	}
}

async function discoverLocalSshKeys(home: string): Promise<LocalSshKeyInfo[]> {
	const sshDir = join(home, ".ssh");
	let names: string[];
	try {
		const dirInfo = await lstat(sshDir);
		if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return [];
		names = await readdir(sshDir);
	} catch {
		return [];
	}
	const regularFiles = new Set<string>();
	for (const name of names) {
		if (await isRegularNonSymlinkFile(join(sshDir, name))) regularFiles.add(name);
	}
	const keys: LocalSshKeyInfo[] = [];
	for (const name of [...regularFiles].sort((a, b) => a.localeCompare(b))) {
		if (keys.length >= MAX_KEYS) break;
		if (!isSafeKeyFilename(name)) continue;
		const hasPublicKey = regularFiles.has(`${name}.pub`);
		if (!hasPublicKey && !PRIVATE_KEY_NAME_RE.test(name)) continue;
		keys.push({ name, path: `~/.ssh/${name}`, hasPublicKey });
	}
	return keys;
}

/**
 * Discovers public SSH config aliases and local private key metadata under `~/.ssh`.
 * Never reads private key contents; skips symlinks and subdirectories.
 */
export async function discoverLocalSsh(home = homedir()): Promise<LocalSshDiscovery> {
	const [configHosts, keys] = await Promise.all([readSshConfigHosts(home), discoverLocalSshKeys(home)]);
	const hosts: LocalSshConfigHost[] = configHosts.map((entry) => ({
		alias: entry.alias,
		...(entry.hostname ? { hostname: entry.hostname } : {}),
		...(entry.port !== undefined ? { port: entry.port } : {}),
		...(entry.user ? { user: entry.user } : {}),
		identityFiles: entry.identityFiles,
		...(entry.proxyJump ? { proxyJump: entry.proxyJump } : {}),
	}));
	return { hosts, keys };
}
