import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { HostKeyPolicy } from "./ssh-host-config";

it("rejects a changed key after restarting without offering to overwrite the pin", async () => {
	const root = await mkdtemp(join(tmpdir(), "drone-pin-"));
	const host = { alias: "pin-test.invalid", host: "pin-test.invalid", transport: "builtin-ssh" } as const;
	const onUnknownHostKey = vi.fn(async () => true);
	const key = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"), Buffer.alloc(36)]);
	try {
		await new HostKeyPolicy({ onUnknownHostKey }, root).verify(host, key);
		const restarted = new HostKeyPolicy({ onUnknownHostKey }, root);
		await expect(restarted.verify(host, key)).resolves.toBe(true);
		key[key.length - 1] = 1;
		await expect(restarted.verify(host, key)).rejects.toThrow(/Host key changed/u);
		expect(onUnknownHostKey).toHaveBeenCalledOnce();
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
