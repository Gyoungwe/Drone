import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { startNshHostDaemon } from "./daemon";

describe("nsh-host daemon workspaceRoots and restoreVault", () => {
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
			stdio: { input: new PassThrough(), output: new PassThrough() },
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
			stdio: { input: new PassThrough(), output: new PassThrough() },
			activateVault: async () => undefined,
		});
		onTestFinished(() => daemon.shutdown());

		const logged = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
		expect(logged).toContain("[nsh-host] restoreVault failed:");
	});
});
