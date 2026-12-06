import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
	HOST_SIGNING_KEY_FILE,
	HostSigningKey,
	type KeyProtector,
	localFileKeyProtector,
} from "../src/storage/host-signing-key";
import { testKeychain } from "./fixtures/test-keychain";

// T666: the host signing key — generated once, sealed by the system keychain, only sign and verify.

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function keyFile() {
	const root = await mkdtemp(join(tmpdir(), "drone-host-key-"));
	roots.push(root);
	return join(root, "user-data", HOST_SIGNING_KEY_FILE);
}

const keyOn = (file: string, protector: KeyProtector | undefined, platform?: NodeJS.Platform) =>
	new HostSigningKey({ file: () => file, protector: () => protector, ...(platform ? { platform } : {}) });

it("generates a 32-byte key on first use, seals it with the keychain, and reuses it after a restart", async () => {
	const file = await keyFile();
	const keychain = testKeychain();
	const first = keyOn(file, keychain);
	expect(await first.available()).toBe(true);
	expect(keychain.sealed).toHaveLength(1);
	expect(Buffer.from(keychain.sealed[0] ?? "", "base64")).toHaveLength(32);
	// On disk only the sealed bytes, owner-only.
	const onDisk = await readFile(file);
	expect(onDisk.toString("utf8")).not.toContain(keychain.sealed[0]);
	if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
	const signature = first.sign("test", "payload");
	expect(signature).toMatch(/^[0-9a-f]{64}$/);
	// A restarted host opens the same file with the same keychain: same key, no new key sealed.
	const restarted = keyOn(file, keychain);
	expect(await restarted.available()).toBe(true);
	expect(keychain.sealed).toHaveLength(1);
	expect(restarted.verify("test", "payload", signature)).toBe(true);
});

it("verifies only an exact signature over the same domain and payload", async () => {
	const key = keyOn(await keyFile(), testKeychain());
	await key.available();
	const signature = key.sign("handoff", "a") ?? "";
	expect(key.verify("handoff", "a", signature)).toBe(true);
	expect(key.verify("handoff", "b", signature)).toBe(false);
	expect(key.verify("other", "a", signature)).toBe(false);
	expect(
		key.verify(
			"handoff",
			"a",
			signature.replace(/^./, (c) => (c === "0" ? "1" : "0")),
		),
	).toBe(false);
	for (const bad of [undefined, "", "xyz", 42, signature.toUpperCase()])
		expect(key.verify("handoff", "a", bad)).toBe(false);
});

it("offers sign and verify only: no method or field hands out the key", async () => {
	const key = keyOn(await keyFile(), testKeychain());
	await key.available();
	const methods = Object.getOwnPropertyNames(HostSigningKey.prototype).filter(
		(name) => name !== "constructor",
	);
	// T671 adds status() and reset(), T685 known(): all return only the state word, never the key.
	expect(methods.sort()).toEqual(["available", "known", "reset", "sign", "status", "verify"]);
	expect(Object.keys(key)).toEqual([]);
	expect(JSON.stringify(key)).toBe("{}");
	expect(await key.status()).toBe("ok");
	expect(await key.reset()).toBe("ok");
	expect(await key.status()).toBe("ok");
});

it("is unavailable without a keychain, when the keychain says so, or on Linux's plain-text store", async () => {
	const file = await keyFile();
	expect(await keyOn(file, undefined).available()).toBe(false);
	expect(await keyOn(file, testKeychain({ available: false })).available()).toBe(false);
	for (const backend of ["basic_text", "unknown"])
		expect(await keyOn(file, testKeychain({ available: true, backend }), "linux").available()).toBe(false);
	expect(await keyOn(file, testKeychain({ available: true, backend: "kwallet5" }), "linux").available()).toBe(
		true,
	);
	// Unavailable means no signature at all, and nothing verifies.
	const none = keyOn(await keyFile(), undefined);
	await none.available();
	expect(none.sign("handoff", "a")).toBeUndefined();
	expect(none.verify("handoff", "a", "0".repeat(64))).toBe(false);
});

it("turns signing off when the key file cannot be opened, and leaves the file alone", async () => {
	const file = await keyFile();
	expect(await keyOn(file, testKeychain()).available()).toBe(true);
	const before = await readFile(file);
	// Another keychain (the entry was replaced) cannot open it.
	expect(await keyOn(file, testKeychain()).available()).toBe(false);
	await writeFile(file, "garbage");
	expect(await keyOn(file, testKeychain()).available()).toBe(false);
	expect((await readFile(file)).toString()).toBe("garbage");
	expect(before.length).toBeGreaterThan(28);
});

it("makes a new key when the key file was deleted: old signatures no longer verify", async () => {
	const file = await keyFile();
	const keychain = testKeychain();
	const old = keyOn(file, keychain);
	await old.available();
	const signature = old.sign("handoff", "a");
	await rm(file);
	const fresh = keyOn(file, keychain);
	expect(await fresh.available()).toBe(true);
	expect(keychain.sealed).toHaveLength(2);
	expect(fresh.verify("handoff", "a", signature)).toBe(false);
});

it("T671 reset: leaves a working key alone, merges concurrent resets, and survives a kill mid-reset", async () => {
	const file = await keyFile();
	const keychain = testKeychain();
	const working = keyOn(file, keychain);
	const signature = (await working.available()) ? working.sign("handoff", "a") : undefined;
	const before = await readFile(file);
	expect(await working.reset()).toBe("ok");
	expect(await readFile(file)).toEqual(before);
	expect(working.verify("handoff", "a", signature)).toBe(true);
	// An unreadable key: two resets at once (a double click) make one new key, sealed once.
	await writeFile(file, "garbage");
	const other = testKeychain();
	const broken = keyOn(file, other);
	expect(await broken.status()).toBe("key-unreadable");
	const states = await Promise.all([broken.reset(), broken.reset()]);
	expect(states).toEqual(["ok", "ok"]);
	expect(other.sealed).toHaveLength(1);
	const sealed = await readFile(file);
	const reopened = keyOn(file, other);
	expect(await reopened.available()).toBe(true);
	expect(reopened.verify("handoff", "a", broken.sign("handoff", "a"))).toBe(true);
	// Killed after the old file was removed and before the new one was renamed into place: only a
	// leftover temp file; the next start makes a fresh key instead of reporting a half state.
	await rm(file);
	await writeFile(`${file}.99999.tmp`, "half");
	const next = keyOn(file, other);
	expect(await next.status()).toBe("ok");
	expect(await readFile(file)).not.toEqual(sealed);
});

it("T802 localFileKeyProtector: creates 0700 dir + 0600 host-signing-key.key, rejects corrupted base64, and verifies across restarts", async () => {
	expect(HOST_SIGNING_KEY_FILE).toBe("host-signing-key.key");
	const file = await keyFile();
	const first = keyOn(file, localFileKeyProtector, "linux");
	expect(await first.status()).toBe("ok");
	if (process.platform !== "win32") {
		expect((await stat(join(file, ".."))).mode & 0o777).toBe(0o700);
		expect((await stat(file)).mode & 0o777).toBe(0o600);
	}
	const signature = first.sign("handoff", "local-0600");
	expect(signature).toMatch(/^[0-9a-f]{64}$/);
	const reopened = keyOn(file, localFileKeyProtector, "linux");
	expect(await reopened.available()).toBe(true);
	expect(reopened.verify("handoff", "local-0600", signature)).toBe(true);

	const validText = (await readFile(file, "utf8")).trim();
	await writeFile(file, `${validText}!!!corrupt!!!`, "utf8");
	const corrupted = keyOn(file, localFileKeyProtector, "linux");
	expect(await corrupted.status()).toBe("key-unreadable");
	expect(await corrupted.reset()).toBe("ok");
	expect(corrupted.verify("handoff", "local-0600", signature)).toBe(false);
});
