import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotRuntime } from "../src/bots/runtime";
import { BotService } from "../src/services/bots";
import type { KeyProtector } from "../src/storage/host-signing-key";
import { SHIPPED_BOTS } from "./fixtures/bundled-bots";
import { gateHost } from "./fixtures/review-gate";
import { testKeychain } from "./fixtures/test-keychain";

// T685: start-up, listing bots and opening the roster never touch the system keychain (on macOS a login
// keychain prompt blocked the main process before the first window). Only the first real sign or verify
// reads or creates the key; a refusal is remembered for the run instead of prompting again.

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** A fake keychain that counts every call (any call may raise a system prompt on a real Mac). */
function countingKeychain(options: { deny?: boolean; inner?: KeyProtector } = {}) {
	const inner = options.inner ?? testKeychain();
	const calls: string[] = [];
	const deny = (name: string) => {
		calls.push(name);
		if (options.deny) throw new Error("User canceled the keychain prompt");
	};
	const protector: KeyProtector = {
		isEncryptionAvailable() {
			calls.push("isEncryptionAvailable");
			return true;
		},
		getSelectedStorageBackend() {
			calls.push("getSelectedStorageBackend");
			return "gnome_libsecret";
		},
		encryptString(text) {
			deny("encryptString");
			return inner.encryptString(text);
		},
		decryptString(sealed) {
			deny("decryptString");
			return inner.decryptString(sealed);
		},
	};
	return { protector, calls };
}

async function host(protector: KeyProtector) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-lazy-key-")));
	roots.push(root);
	const cwd = join(root, "project");
	await mkdir(cwd);
	const bots = new BotRuntime({
		agentDir: () => join(root, "agent"),
		bundled: () => SHIPPED_BOTS,
		keyProtector: () => protector,
		keyDir: () => join(root, "user-data"),
	});
	return { bots, cwd, service: new BotService(bots) };
}

describe("lazy host signing key", () => {
	it("starts, lists bots and opens the roster without a single keychain call", async () => {
		const { protector, calls } = countingKeychain();
		const { bots, cwd, service } = await host(protector);
		await bots.recoverInterruptedRuns();
		const agents = await bots.discover(cwd, { projectTrusted: true });
		const roster = await bots.catalog(cwd, true);
		await bots.mainBot();
		expect(await service.signingStatus()).toEqual({ state: "unknown" });
		expect(calls).toEqual([]);
		// Unknown is not a refusal: analysis and review stay dispatchable until the first signature says otherwise.
		expect(agents.map((agent) => agent.name)).toEqual(expect.arrayContaining(["analysis", "review"]));
		expect(roster.find((entry) => entry.bot.id === "analysis")?.bot.state).not.toBe("draft");
	});

	it("touches the keychain once at the first signature and not again afterwards", async () => {
		const { protector, calls } = countingKeychain();
		const { bots, cwd, service } = await host(protector);
		expect(await bots.handoffStore().signingAvailable()).toBe(true);
		expect(calls.filter((name) => name === "encryptString")).toHaveLength(1);
		const after = calls.length;
		expect(await bots.handoffStore().signingAvailable()).toBe(true);
		await bots.catalog(cwd, true);
		expect(await service.signingStatus()).toEqual({ state: "ok" });
		expect(calls).toHaveLength(after);
	});

	it("remembers a refused keychain for the run: no second prompt, the two bots become drafts", async () => {
		const { protector, calls } = countingKeychain({ deny: true });
		const { bots, cwd, service } = await host(protector);
		expect(await bots.handoffStore().signingAvailable()).toBe(false);
		const prompts = calls.filter((name) => name === "encryptString").length;
		expect(prompts).toBe(1);
		for (let attempt = 0; attempt < 3; attempt += 1)
			expect(await bots.handoffStore().signingAvailable()).toBe(false);
		expect(calls.filter((name) => name === "encryptString")).toHaveLength(prompts);
		// The roster now tells the truth about what the first use found; the gate already refuses unsigned work.
		expect(await service.signingStatus()).toEqual({ state: "key-unreadable" });
		const analysis = (await bots.catalog(cwd, true)).find((entry) => entry.bot.id === "analysis");
		expect(analysis?.bot.state).toBe("draft");
	});

	it("reports no keychain at all without probing when none is injected", async () => {
		const bots = new BotRuntime({ agentDir: () => tmpdir(), keyProtector: () => undefined });
		expect(bots.signingKey.known()).toBe("keychain-unavailable");
	});

	it("defers the start-up repair of interrupted work until the key is first used", async () => {
		const inner = testKeychain();
		const before = await gateHost({ keychain: inner });
		roots.push(before.root);
		const crashed = await before.work(before.find("analysis"));
		// A restart: same data, a keychain that counts its calls.
		const { protector, calls } = countingKeychain({ inner });
		const bots = new BotRuntime({
			agentDir: () => before.agentDir,
			bundled: () => SHIPPED_BOTS,
			keyProtector: () => protector,
			keyDir: () => join(before.root, "user-data"),
		});
		expect(await bots.recoverInterruptedRuns()).toBe(1);
		expect(calls).toEqual([]);
		await bots.handoffs.get(crashed.runId);
		await vi.waitFor(async () =>
			expect((await bots.handoffs.get(crashed.runId))?.report).toMatchObject({
				author: "host",
				hostReason: "run-interrupted",
			}),
		);
		expect((await bots.handoffs.get(crashed.runId))?.signatureValid).toBe(true);
	});
});
