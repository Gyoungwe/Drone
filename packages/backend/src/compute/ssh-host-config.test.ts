import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { HostKeyPolicy, strictSshOptions } from "./ssh-host-config";

it("rejects a changed key after restarting without offering to overwrite the pin", async () => {
	const root = await mkdtemp(join(tmpdir(), "drone-pin-"));
	const host = { alias: "pin-test.invalid", host: "pin-test.invalid", transport: "builtin-ssh" } as const;
	const onUnknownHostKey = vi.fn(async () => true);
	const key = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"), Buffer.alloc(36)]);
	try {
		const reject = vi.fn(async () => false);
		await expect(new HostKeyPolicy({ onUnknownHostKey: reject }, root).verify(host, key)).rejects.toThrow();
		expect(reject).toHaveBeenCalledWith(
			expect.objectContaining({ fingerprint: expect.stringMatching(/^SHA256:/u) }),
		);
		await new HostKeyPolicy({ onUnknownHostKey }, root).verify(host, key);
		expect(onUnknownHostKey).toHaveBeenCalledWith(reject.mock.calls[0]?.at(0));
		const restarted = new HostKeyPolicy({ onUnknownHostKey }, root);
		expect(await restarted.pinned(host)).toBe(true);
		expect(await restarted.pinned({ ...host, host: "another.invalid" })).toBe(false);
		await expect(restarted.verify(host, key)).resolves.toBe(true);
		// Same alias with a different host address or different port must still require confirmation.
		await expect(
			new HostKeyPolicy({ onUnknownHostKey: reject }, root).verify({ ...host, host: "another.invalid" }, key),
		).rejects.toThrow(/not accepted/u);
		await expect(
			new HostKeyPolicy({ onUnknownHostKey: reject }, root).verify({ ...host, port: 2222 }, key),
		).rejects.toThrow(/not accepted/u);
		key[key.length - 1] = 1;
		await expect(restarted.verify(host, key)).rejects.toThrow(/Host key changed/u);
		expect(onUnknownHostKey).toHaveBeenCalledOnce();
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

it("enforces strict SSH options and rejects malformed known_hosts paths", () => {
	const opts = strictSshOptions("/tmp/drone/compute/known_hosts");
	expect(opts).toContain("StrictHostKeyChecking=yes");
	expect(opts).toContain("ControlMaster=no");
	expect(opts).toContain("ControlPath=none");
	expect(opts).toContain("GlobalKnownHostsFile=none");
	expect(() => strictSshOptions('/tmp/"bad"/known_hosts')).toThrow();
	expect(() => strictSshOptions("/tmp/bad\nknown_hosts")).toThrow();
});
