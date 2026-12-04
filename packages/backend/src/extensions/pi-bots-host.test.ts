import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it } from "vitest";
import { bundledDigest } from "../bots/catalog";
import { BotHostRuntime } from "../bots/host-runtime";
import { readBundledExtensions } from "../extensions/bundled";
import { attachPiBotsHostListeners, PI_BOTS_EVENTS } from "../extensions/pi-bots-host";
import { PiBotsStoreLoader } from "../extensions/pi-bots-store";
import { resolveChildPermissionMode } from "../tools/subagent/runner";

const roots: string[] = [];
afterEach(() => {
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-bots-host-"));
	roots.push(dir);
	return dir;
}

async function request(
	bus: ReturnType<typeof createEventBus>,
	topic: string,
	payload: Record<string, unknown>,
) {
	const replies: unknown[] = [];
	bus.emit(topic, { v: 1, ...payload, reply: (v: unknown) => replies.push(v) });
	return replies.length ? await replies[0] : undefined;
}

it("enforces permission: full only at depth 1 with interactive user parent", () => {
	expect(resolveChildPermissionMode({ permission: "full", depth: 1, parentHasUser: true })).toBe(
		"fullAccess",
	);
	expect(resolveChildPermissionMode({ permission: "full", depth: 2, parentHasUser: true })).toBe("default");
	expect(resolveChildPermissionMode({ permission: "full", depth: 1, parentHasUser: false })).toBe("default");
	expect(resolveChildPermissionMode({ permission: "ask", depth: 1, parentHasUser: true })).toBe("default");
});

it("verifies bundled digests, enforces approval confirmation, and bridges slots", async () => {
	const dir = makeTempDir();
	const botFile = join(dir, "review.md");
	const content = "---\nid: review\nname: review\n---\nReview prompt.\n";
	writeFileSync(botFile, content);
	const digest = bundledDigest(content);
	const bots = new BotHostRuntime({
		agentDir: () => dir,
		bundled: () => ({ dir, digests: { "review.md": digest } }),
	});
	const bus = createEventBus();
	const detach = attachPiBotsHostListeners(bus, {
		bots,
		cwd: dir,
		getModelRuntime: async () => ({}) as never,
		getSubagentModel: async () => undefined,
		projectTrusted: () => true,
	});
	expect(await request(bus, PI_BOTS_EVENTS.bundledVerify, { sourcePath: botFile, sha256: digest })).toEqual({
		ok: true,
	});
	expect(
		await request(bus, PI_BOTS_EVENTS.bundledVerify, { sourcePath: botFile, sha256: "0".repeat(64) }),
	).toMatchObject({ ok: false });
	expect(
		await request(bus, PI_BOTS_EVENTS.approvalConfirm, {
			botId: "custom",
			name: "Custom",
			sourcePath: join(dir, "custom.md"),
			sourceKind: "user",
			sha256: "a".repeat(64),
			tools: ["read"],
			prompt: "Hello",
		}),
	).toMatchObject({ approved: false });
	const slot = (await request(bus, PI_BOTS_EVENTS.slot, {
		action: "acquire",
		runId: "r1",
		background: false,
	})) as { granted: boolean; leaseId: string };
	expect(slot.granted).toBe(true);
	expect(
		await request(bus, PI_BOTS_EVENTS.slot, { action: "release", runId: "r1", leaseId: slot.leaseId }),
	).toEqual({ released: true });
	detach();
});

it("signs and verifies handoff payloads via host keychain", async () => {
	const dir = makeTempDir();
	const keychain = {
		isEncryptionAvailable: () => true,
		encryptString: (s: string) => Buffer.from(s, "utf8"),
		decryptString: (b: Buffer) => b.toString("utf8"),
	};
	const bots = new BotHostRuntime({
		agentDir: () => dir,
		keyProtector: () => keychain,
		keyDir: () => dir,
	});
	const bus = createEventBus();
	const detach = attachPiBotsHostListeners(bus, {
		bots,
		cwd: dir,
		getModelRuntime: async () => ({}) as never,
		getSubagentModel: async () => undefined,
		projectTrusted: () => true,
	});
	const payload = { id: "ho-1", runId: "r1", botId: "review", verdict: "pass", reviewedFiles: [] };
	const signed = (await request(bus, PI_BOTS_EVENTS.handoffSign, { payload })) as {
		signed: boolean;
		signature?: string;
	};
	expect(signed.signed).toBe(true);
	expect(await request(bus, PI_BOTS_EVENTS.handoffVerify, { payload, signature: signed.signature })).toEqual({
		valid: true,
	});
	expect(
		await request(bus, PI_BOTS_EVENTS.handoffVerify, {
			payload: { ...payload, verdict: "issue" },
			signature: signed.signature,
		}),
	).toMatchObject({ valid: false });
	detach();
});

it("loads staged @gyoungwe/pi-bots/store dynamically", async () => {
	const extModules = resolve(import.meta.dirname, "../../../desktop/extension-packages/node_modules");
	const packages = readBundledExtensions([extModules]);
	const loader = new PiBotsStoreLoader(() => packages.find((pkg) => pkg.key === "pi-bots"));
	const store = await loader.store();
	expect(typeof store.readBotRoster).toBe("function");
	expect(typeof store.readItems).toBe("function");
	expect(typeof store.listArmedWaits).toBe("function");
	expect(store.BOT_PROPOSAL_CUSTOM_TYPE).toBe("pi-bots:proposal");
});
