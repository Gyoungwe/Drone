import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { HostCredentialVault } from "../extensions/credential-vault";
import { createOpsHandlers } from "../nsh-host/handlers/ops";
import type { ComputeHostAdapter } from "../services/compute-adapter";
import type { KeyProtector } from "../storage/host-signing-key";
import { discoverLocalSsh } from "./ssh-discovery";
import { resolveIdentityFile } from "./ssh-host-config";

function makeMemoryProtector(): KeyProtector {
	return {
		isEncryptionAvailable: () => true,
		getSelectedStorageBackend: () => "local_file",
		encryptString: (plain) => Buffer.from(plain, "utf8"),
		decryptString: (buf) => buf.toString("utf8"),
	};
}

function makeFakeHostAdapter(hosts: Map<string, Record<string, unknown>>): ComputeHostAdapter {
	return {
		listHosts: vi.fn(async () => [...hosts.values()]),
		getHost: vi.fn(async (id: string) => hosts.get(id) ?? null),
		saveHost: vi.fn(async (input: Record<string, unknown>) => {
			const row = {
				id: String(input.alias),
				alias: String(input.alias),
				displayName: String(input.displayName),
				kind: String(input.kind),
				endpoint: input.endpoint,
				port: input.port,
				user: input.user,
				workspaceRoot: input.workspaceRoot,
				health: { status: "healthy" },
			};
			hosts.set(row.id, row);
			return row;
		}),
		removeHost: vi.fn(async (id: string) => {
			hosts.delete(id);
		}),
		listJobs: vi.fn(async () => []),
	} as unknown as ComputeHostAdapter;
}

describe("discoverLocalSsh", () => {
	it("reads ~/.ssh/config hosts and key metadata without reading key contents or following symlinks", async () => {
		const home = await mkdtemp(join(tmpdir(), "drone-ssh-disc-"));
		const sshDir = join(home, ".ssh");
		try {
			await mkdir(sshDir, { recursive: true });
			await writeFile(
				join(sshDir, "config"),
				[
					"Host bio-hpc",
					"  HostName hpc.example.edu",
					"  User researcher",
					"  Port 2222",
					"  IdentityFile ~/.ssh/id_ed25519",
					"  ProxyJump bastion",
					"",
					"Host *",
					"  ServerAliveInterval 60",
				].join("\n"),
			);
			await writeFile(join(sshDir, "id_ed25519"), "PRIVATE-KEY-NEVER-READ");
			await chmod(join(sshDir, "id_ed25519"), 0o000);
			await writeFile(join(sshDir, "id_ed25519.pub"), "ssh-ed25519 AAAA test@local");
			await writeFile(join(sshDir, "cluster.pem"), "PEM-NEVER-READ");
			await mkdir(join(sshDir, "subdir"));
			await writeFile(join(home, "outside_key"), "OUTSIDE");
			await symlink(join(home, "outside_key"), join(sshDir, "id_symlink"));

			const result = await discoverLocalSsh(home);
			expect(result.hosts).toEqual([
				{
					alias: "bio-hpc",
					hostname: "hpc.example.edu",
					port: 2222,
					user: "researcher",
					identityFiles: ["~/.ssh/id_ed25519"],
					proxyJump: "bastion",
				},
			]);
			expect(result.keys).toEqual([
				{ name: "cluster.pem", path: "~/.ssh/cluster.pem", hasPublicKey: false },
				{ name: "id_ed25519", path: "~/.ssh/id_ed25519", hasPublicKey: true },
			]);
			expect(JSON.stringify(result)).not.toContain("PRIVATE-KEY-NEVER-READ");
		} finally {
			await chmod(join(sshDir, "id_ed25519"), 0o600).catch(() => undefined);
			await rm(home, { recursive: true, force: true });
		}
	});
});

describe("HostCredentialVault SSH slots and ops host CRUD redaction", () => {
	it("saves, renames, clears SSH secrets and exposes only boolean flags", async () => {
		const dir = await mkdtemp(join(tmpdir(), "drone-ssh-vault-"));
		try {
			const vault = new HostCredentialVault(join(dir, "creds.json"), () => makeMemoryProtector());
			await vault.saveSsh("hpc-01", { password: "s3cr3t-password", passphrase: "key-passphrase" });
			expect(await vault.ssh("hpc-01")).toEqual({
				hostId: "hpc-01",
				password: "s3cr3t-password",
				passphrase: "key-passphrase",
			});
			expect((await vault.sshFlags()).get("hpc-01")).toEqual({ passwordSet: true, passphraseSet: true });

			await vault.renameSsh("hpc-01", "hpc-02");
			expect(await vault.ssh("hpc-01")).toBeNull();
			expect((await vault.ssh("hpc-02"))?.password).toBe("s3cr3t-password");

			await vault.saveSsh("hpc-02", { clearPassword: true });
			expect(await vault.ssh("hpc-02")).toEqual({ hostId: "hpc-02", passphrase: "key-passphrase" });
			await vault.clearSsh("hpc-02");
			expect(await vault.ssh("hpc-02")).toBeNull();
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("ops host CRUD redaction and rename migration", () => {
	it("never leaks plaintext passwords in ops host CRUD and migrates/clears secrets on rename/delete", async () => {
		const dir = await mkdtemp(join(tmpdir(), "drone-ssh-ops-"));
		try {
			const vault = new HostCredentialVault(join(dir, "creds.json"), () => makeMemoryProtector());
			const hosts = new Map<string, Record<string, unknown>>();
			const handlers = createOpsHandlers({
				agentDir: dir,
				defaultCwd: dir,
				workspaceRoots: new Set([dir]),
				backend: {
					computeAdapter: makeFakeHostAdapter(hosts),
					extensionCredentials: vault,
					directJobs: { list: vi.fn(async () => []), close: vi.fn() } as unknown as NonNullable<
						Parameters<typeof createOpsHandlers>[0]["backend"]["directJobs"]
					>,
				},
				emitEvent: vi.fn(),
			});

			const added = (await handlers["ops.addHost"]?.({
				label: "GPU Node",
				alias: "gpu-01",
				hostname: "10.0.0.9",
				port: 2222,
				username: "bio",
				authType: "password",
				password: "ultra-secret-password",
				defaultRemoteDir: "/scratch/bio",
			})) as Record<string, unknown>;
			expect(added.passwordSet).toBe(true);
			expect(added.authType).toBe("password");
			expect(added.defaultRemoteDir).toBe("/scratch/bio");
			expect(JSON.stringify(added)).not.toContain("ultra-secret-password");
			expect(JSON.stringify([...hosts.values()])).not.toContain("ultra-secret-password");

			const renamed = (await handlers["ops.updateHost"]?.("gpu-01", { alias: "gpu-02" })) as Record<
				string,
				unknown
			>;
			expect(renamed.id).toBe("gpu-02");
			expect(renamed.passwordSet).toBe(true);
			expect(renamed.hostname).toBe("10.0.0.9");
			expect(renamed.port).toBe(2222);
			expect(renamed.username).toBe("bio");
			expect(renamed.defaultRemoteDir).toBe("/scratch/bio");
			expect(await vault.ssh("gpu-01")).toBeNull();
			expect((await vault.ssh("gpu-02"))?.password).toBe("ultra-secret-password");

			await handlers["ops.deleteHost"]?.("gpu-02");
			expect(await vault.ssh("gpu-02")).toBeNull();
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("SSH credential and identityFile security regressions", () => {
	it("clears stale target credentials on rename/add and rejects NUL in secrets", async () => {
		const dir = await mkdtemp(join(tmpdir(), "drone-ssh-stale-"));
		try {
			const vault = new HostCredentialVault(join(dir, "creds.json"), () => makeMemoryProtector());
			const hosts = new Map<string, Record<string, unknown>>();
			const handlers = createOpsHandlers({
				agentDir: dir,
				defaultCwd: dir,
				workspaceRoots: new Set([dir]),
				backend: {
					computeAdapter: makeFakeHostAdapter(hosts),
					extensionCredentials: vault,
					directJobs: { list: vi.fn(async () => []), close: vi.fn() } as unknown as NonNullable<
						Parameters<typeof createOpsHandlers>[0]["backend"]["directJobs"]
					>,
				},
				emitEvent: vi.fn(),
			});
			await vault.saveSsh("stale-target", { password: "old-leaked-password" });
			await vault.renameSsh("no-secret-src", "stale-target");
			expect(await vault.ssh("stale-target")).toBeNull();

			await vault.saveSsh("reused-alias", { password: "stale-password" });
			const fresh = (await handlers["ops.addHost"]?.({
				label: "Fresh Node",
				alias: "reused-alias",
				hostname: "10.0.0.10",
			})) as Record<string, unknown>;
			expect(fresh.passwordSet).toBeUndefined();
			expect(await vault.ssh("reused-alias")).toBeNull();

			await expect(
				handlers["ops.addHost"]?.({ label: "Bad Secret", alias: "bad-secret", password: "abc\0def" }),
			).rejects.toThrow();
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("rejects symlinked ~/.ssh dir in discoverLocalSsh and symlink/relative escapes in resolveIdentityFile", async () => {
		const fakeHome = await mkdtemp(join(tmpdir(), "drone-ssh-sym-"));
		const realOutside = await mkdtemp(join(tmpdir(), "drone-ssh-outside-"));
		const linkName = `.drone-test-sym-${process.pid}-${Date.now()}`;
		const userSshDir = join(homedir(), ".ssh");
		const createdLink = join(userSshDir, linkName);
		try {
			await writeFile(join(realOutside, "secret.key"), "SECRET");
			await symlink(realOutside, join(fakeHome, ".ssh"));
			expect((await discoverLocalSsh(fakeHome)).keys).toEqual([]);

			expect(() => resolveIdentityFile("id_ed25519")).toThrow(/inside ~\/\.ssh/iu);
			expect(() => resolveIdentityFile("~other/.ssh/id_ed25519")).toThrow(/inside ~\/\.ssh/iu);

			await mkdir(userSshDir, { recursive: true });
			await symlink(join(realOutside, "secret.key"), createdLink);
			expect(() => resolveIdentityFile(`~/.ssh/${linkName}`)).toThrow(/inside ~\/\.ssh/iu);
		} finally {
			await rm(createdLink, { force: true }).catch(() => undefined);
			await rm(fakeHome, { recursive: true, force: true });
			await rm(realOutside, { recursive: true, force: true });
		}
	});
});
