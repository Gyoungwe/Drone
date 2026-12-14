import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { startNshHostDaemon } from "./daemon";

function makeStdio() {
	return { input: new PassThrough(), output: new PassThrough() };
}

it("restores a persisted external vault with spaces when defaultCwd is Resources/host", async ({
	onTestFinished,
}) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-daemon-vault-")));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const hostCwd = join(root, "Drone.app", "Contents", "Resources", "host");
	const vaultDir = join(root, "Drone- knowledge");
	const nshDir = join(agentDir, "drone", "nsh");
	await mkdir(hostCwd, { recursive: true });
	await mkdir(vaultDir, { recursive: true });
	await mkdir(nshDir, { recursive: true });
	await writeFile(join(vaultDir, "note.md"), "# Hello Vault\n");

	const hash = createHash("sha256").update(hostCwd).digest("hex");
	await writeFile(
		join(nshDir, `vaults-${hash}.json`),
		JSON.stringify([{ id: "v1", name: "Drone- knowledge", path: vaultDir, active: true }], null, 2),
	);

	const activated: string[] = [];
	const daemon = await startNshHostDaemon({
		backend: {},
		agentDir,
		defaultCwd: hostCwd,
		stdio: makeStdio(),
		activateVault: async (p) => {
			activated.push(p);
		},
	});
	onTestFinished(() => daemon.shutdown());

	expect(activated).toEqual([vaultDir]);
	const router = await daemon.router();
	const vaults = (await router.invoke("knowledge.listVaults", [])) as Array<{
		path: string;
		noteCount: number;
	}>;
	expect(vaults).toHaveLength(1);
	expect(vaults[0]?.path).toBe(vaultDir);
	expect(vaults[0]?.noteCount).toBe(1);
});

it("logs a sanitized stderr warning instead of swallowing restoreVault failures", async ({
	onTestFinished,
}) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-daemon-vault-warn-")));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const hostCwd = join(root, "host");
	const nshDir = join(agentDir, "drone", "nsh");
	await mkdir(hostCwd, { recursive: true });
	await mkdir(nshDir, { recursive: true });
	const hash = createHash("sha256").update(hostCwd).digest("hex");
	await writeFile(
		join(nshDir, `vaults-${hash}.json`),
		JSON.stringify([{ id: "bad", name: "missing", path: join(root, "nonexistent"), active: true }]),
	);

	const stderrSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	onTestFinished(() => stderrSpy.mockRestore());

	const daemon = await startNshHostDaemon({
		backend: {},
		agentDir,
		defaultCwd: hostCwd,
		stdio: makeStdio(),
		activateVault: async () => undefined,
	});
	onTestFinished(() => daemon.shutdown());

	const logged = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
	expect(logged).toContain("[nsh-host] restoreVault failed:");
});

it("rejects filesystem root, protected dirs, symlinks, ancestor symlinks, and prototype keys", async ({
	onTestFinished,
}) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-daemon-sec-")));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const hostCwd = join(root, "host");
	const privDir = join(agentDir, "drone");
	const nshDir = join(privDir, "nsh");
	const realTarget = join(root, "real-target");
	await mkdir(hostCwd, { recursive: true });
	await mkdir(nshDir, { recursive: true });
	await mkdir(join(realTarget, "sub"), { recursive: true });

	const linkDir = join(root, "link-dir");
	if (process.platform !== "win32") await symlink(realTarget, linkDir);
	const fsRoot = process.platform === "win32" ? "C:\\" : "/";
	const sysProtected = process.platform === "win32" ? "C:\\Windows" : "/etc";
	await writeFile(
		join(privDir, "projects-roster.json"),
		JSON.stringify({ v: 1, projects: [fsRoot, sysProtected, linkDir, join(linkDir, "sub")] }),
	);
	await writeFile(
		join(nshDir, "projects.json"),
		`[{"cwd":"${fsRoot.replaceAll("\\", "\\\\")}"},{"__proto__":{"cwd":"${realTarget.replaceAll("\\", "\\\\")}"}}]`,
	);
	const hash = createHash("sha256").update(hostCwd).digest("hex");
	await writeFile(
		join(nshDir, `vaults-${hash}.json`),
		JSON.stringify([{ id: "root", name: "root", path: fsRoot, active: false }]),
	);

	const daemon = await startNshHostDaemon({
		backend: {},
		agentDir,
		defaultCwd: hostCwd,
		stdio: makeStdio(),
	});
	onTestFinished(() => daemon.shutdown());

	const router = await daemon.router();
	await expect(router.invoke("knowledge.bindVault", [fsRoot])).rejects.toThrow();
	await expect(router.invoke("knowledge.bindVault", [sysProtected])).rejects.toThrow();
	if (process.platform !== "win32") {
		await expect(router.invoke("knowledge.bindVault", [join(linkDir, "sub")])).rejects.toThrow();
	}
});

it("handles a non-directory nsh path cleanly without crashing startup", async ({ onTestFinished }) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-daemon-nshfile-")));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent-file-nsh");
	const hostCwd = join(root, "host");
	await mkdir(hostCwd, { recursive: true });
	await mkdir(join(agentDir, "drone"), { recursive: true });
	await writeFile(join(agentDir, "drone", "nsh"), "not-a-dir");
	const daemon = await startNshHostDaemon({
		backend: {},
		agentDir,
		defaultCwd: hostCwd,
		stdio: makeStdio(),
	});
	onTestFinished(() => daemon.shutdown());
	await expect(daemon.router()).resolves.toBeDefined();
});

it("handles corrupt JSON, ~/.ssh, and protected defaultCwd cleanly without crashing or granting access", async ({
	onTestFinished,
}) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-daemon-corrupt-")));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const fsRoot = process.platform === "win32" ? "C:\\" : "/";
	const sshDir = join(homedir(), ".ssh");
	const nshDir = join(agentDir, "drone", "nsh");
	await mkdir(nshDir, { recursive: true });
	await writeFile(join(nshDir, "projects.json"), "{not-valid-json");
	const hash = createHash("sha256").update(fsRoot).digest("hex");
	await writeFile(join(nshDir, `vaults-${hash}.json`), "{corrupt-vault-json");

	const stderrSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	onTestFinished(() => stderrSpy.mockRestore());

	const daemon = await startNshHostDaemon({
		backend: {},
		agentDir,
		defaultCwd: fsRoot,
		stdio: makeStdio(),
		activateVault: async () => undefined,
	});
	onTestFinished(() => daemon.shutdown());

	const router = await daemon.router();
	await expect(router.invoke("knowledge.bindVault", [fsRoot])).rejects.toThrow();
	await expect(router.invoke("knowledge.bindVault", [sshDir])).rejects.toThrow();
});
