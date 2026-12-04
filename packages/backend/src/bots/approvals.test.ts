import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import type { DispatchServicePort } from "../dispatch/service";
import { attachPiBotsHostListeners, PI_BOTS_EVENTS } from "../extensions/pi-bots-host";
import type { PiBotsDefinition, PiBotsStoreLibrary, PiBotsStoreSource } from "../extensions/pi-bots-store";
import { JsonStore } from "../json-store";
import { BotService } from "../services/bots";
import { droneDir } from "../storage/drone-dir";
import type { KeyProtector } from "../storage/host-signing-key";
import { BOT_APPROVALS_FILE, type BotApprovalRecord, BotApprovalStore } from "./approvals";
import { BotHostRuntime } from "./host-runtime";

const roots: string[] = [];
afterEach(() => {
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "bot-approvals-"));
	roots.push(dir);
	return dir;
}

function sha256Text(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function makeMemoryProtector(available = true) {
	const isEncryptionAvailable = vi.fn(() => available);
	const encryptString = vi.fn((plain: string) => Buffer.from(plain, "utf8"));
	const decryptString = vi.fn((cipher: Buffer) => cipher.toString("utf8"));
	const protector: KeyProtector = { isEncryptionAvailable, encryptString, decryptString };
	return { protector, isEncryptionAvailable, encryptString, decryptString };
}

function makePiBotsSource(files: () => Array<{ id: string; name: string; path: string }>): PiBotsStoreSource {
	const readBotRoster: PiBotsStoreLibrary["readBotRoster"] = () =>
		files().map((item): PiBotsDefinition => {
			const content = readFileSync(item.path, "utf8");
			return {
				id: item.id,
				idDerived: false,
				name: item.name,
				description: "Custom bot",
				tools: ["read"],
				skills: [],
				extensions: [],
				memoryAccess: {},
				permission: "ask",
				calls: [],
				schedule: [],
				enabled: true,
				prompt: content,
				sourceKind: "user",
				sourcePath: item.path,
				sha256: sha256Text(content),
				bundled: false,
				bundledVerified: false,
			};
		});
	const library: PiBotsStoreLibrary = {
		BOT_PROPOSAL_CUSTOM_TYPE: "pi-bots:proposal",
		sha256Text,
		readBotRoster,
		findBotInRoster: (roster, nameOrId) => roster.find((b) => b.id === nameOrId || b.name === nameOrId),
		listHandoffs: () => [],
		readHandoff: () => undefined,
		findLatestReviewHandoff: () => undefined,
		verifyHandoffFiles: () => ({ filesUnchanged: true, changedFiles: [] }),
		listRunRecords: () => [],
		readRunRecord: () => undefined,
		readItems: () => [],
		readItem: () => undefined,
		readWaits: () => [],
		readWait: () => undefined,
		listArmedWaits: () => [],
		matchWaitFilter: () => false,
		getPiBotsPaths: () => {
			throw new Error("not used");
		},
		parseBotMarkdown: () => {
			throw new Error("not used");
		},
	};
	return { store: async () => library };
}

function makeBotService(bots: BotHostRuntime): BotService {
	const emptyPrefs = {
		hiddenModels: {},
		subagentModels: {},
		subagentThinking: {},
		backgroundReviewerModel: false,
	};
	const models = {
		getSubagentModel: async () => undefined,
		setSubagentModel: async () => emptyPrefs,
		getSubagentThinking: async () => undefined,
		setSubagentThinking: async () => emptyPrefs,
	};
	return new BotService(bots, models, {} as DispatchServicePort, () => true);
}

async function confirmViaBus(
	bots: BotHostRuntime,
	cwd: string,
	payload: { botId: string; name: string; sourcePath: string; sha256: string },
	confirm?: () => Promise<boolean>,
): Promise<{ approved: boolean; reason?: string }> {
	const bus = createEventBus();
	const detach = attachPiBotsHostListeners(bus, {
		bots,
		cwd,
		getModelRuntime: async () => ({}) as never,
		getSubagentModel: async () => undefined,
		projectTrusted: () => true,
		...(confirm ? { confirm } : {}),
	});
	try {
		const replies: unknown[] = [];
		bus.emit(PI_BOTS_EVENTS.approvalConfirm, {
			v: 1,
			...payload,
			sourceKind: "user",
			tools: ["read"],
			prompt: "Custom prompt",
			reply: (value: unknown) => replies.push(value),
		});
		return (await replies[0]) as { approved: boolean; reason?: string };
	} finally {
		detach();
	}
}

function makeRuntime(dir: string, protector: KeyProtector, piBots?: PiBotsStoreSource): BotHostRuntime {
	return new BotHostRuntime({
		agentDir: () => dir,
		keyDir: () => dir,
		keyProtector: () => protector,
		...(piBots ? { piBots } : {}),
	});
}

it("recalls signed confirmation across restarts in approval.confirm/v1 (including unattended) and BotService.list/get", async () => {
	const dir = makeTempDir();
	const botPath = join(dir, "custom.md");
	const content = "---\nid: custom\nname: Custom\n---\nHello.\n";
	writeFileSync(botPath, content);
	const sha256 = sha256Text(content);
	const payload = { botId: "custom", name: "Custom", sourcePath: botPath, sha256 };
	const { protector } = makeMemoryProtector(true);
	const piBots = makePiBotsSource(() => [{ id: "custom", name: "Custom", path: botPath }]);

	const runtime1 = makeRuntime(dir, protector, piBots);
	const confirm1 = vi.fn(async () => true);
	expect(await confirmViaBus(runtime1, dir, payload, confirm1)).toEqual({ approved: true });
	expect(confirm1).toHaveBeenCalledTimes(1);

	// Simulate restart with a fresh BotHostRuntime: unattended approval.confirm/v1 (!confirm) must pass.
	expect(await confirmViaBus(makeRuntime(dir, protector, piBots), dir, payload)).toEqual({
		approved: true,
	});

	// Simulate another restart: BotService.list and BotService.get must surface approved state immediately.
	const listed = await makeBotService(makeRuntime(dir, protector, piBots)).list({});
	expect(listed[0]).toMatchObject({
		id: "custom",
		approval: "approved",
		confirmedBefore: true,
		state: "ready",
	});

	const detail = await makeBotService(makeRuntime(dir, protector, piBots)).get({ id: "custom" });
	expect(detail).toMatchObject({
		id: "custom",
		approval: "approved",
		confirmedBefore: true,
		state: "ready",
	});
});

it("rejects and re-prompts after restart when digest, signature, or bot file is tampered", async () => {
	const dir = makeTempDir();
	const botPath = join(dir, "custom.md");
	const content = "---\nid: custom\nname: Custom\n---\nSafe prompt.\n";
	writeFileSync(botPath, content);
	const sha256 = sha256Text(content);
	const payload = { botId: "custom", name: "Custom", sourcePath: botPath, sha256 };
	const { protector } = makeMemoryProtector(true);
	const approvalsPath = join(droneDir(dir), BOT_APPROVALS_FILE);

	await makeRuntime(dir, protector).rememberConfirmation(botPath, sha256);
	const originalJson = readFileSync(approvalsPath, "utf8");
	const original = JSON.parse(originalJson) as BotApprovalRecord;
	const key = resolve(botPath);

	const expectReprompt = async (targetPayload = payload) => {
		const prompt = vi.fn(async () => false);
		const res = await confirmViaBus(makeRuntime(dir, protector), dir, targetPayload, prompt);
		expect(res.approved).toBe(false);
		expect(prompt).toHaveBeenCalledTimes(1);
	};

	// 1. Tamper approved digest
	writeFileSync(
		approvalsPath,
		JSON.stringify({ ...original, approved: { ...original.approved, [key]: "1".repeat(64) } }),
	);
	await expectReprompt();

	// 2. Tamper signature
	writeFileSync(
		approvalsPath,
		JSON.stringify({ ...original, signatures: { ...original.signatures, [key]: "2".repeat(64) } }),
	);
	await expectReprompt();

	// 3. Remove signature
	writeFileSync(approvalsPath, JSON.stringify({ v: 1, approved: original.approved }));
	await expectReprompt();

	// 4. Restore valid approval record, but modify bot file content (new sha256)
	writeFileSync(approvalsPath, originalJson);
	const newContent = "---\nid: custom\nname: Custom\n---\nModified prompt.\n";
	writeFileSync(botPath, newContent);
	await expectReprompt({ ...payload, sha256: sha256Text(newContent) });
});

it("falls back to in-memory confirmation when keyProtector is unavailable", async () => {
	const dir = makeTempDir();
	const botPath = join(dir, "custom.md");
	const content = "---\nid: custom\nname: Custom\n---\nHello.\n";
	writeFileSync(botPath, content);
	const payload = { botId: "custom", name: "Custom", sourcePath: botPath, sha256: sha256Text(content) };
	const { protector } = makeMemoryProtector(false);

	const runtime1 = makeRuntime(dir, protector);
	const prompt1 = vi.fn(async () => true);
	expect(await confirmViaBus(runtime1, dir, payload, prompt1)).toEqual({ approved: true });
	expect(prompt1).toHaveBeenCalledTimes(1);

	// Same process: in-memory confirmation still holds without prompting again.
	expect(await confirmViaBus(runtime1, dir, payload)).toEqual({ approved: true });

	// Fresh process: no valid signature on disk, so it must prompt again.
	const prompt2 = vi.fn(async () => false);
	const res2 = await confirmViaBus(makeRuntime(dir, protector), dir, payload, prompt2);
	expect(res2.approved).toBe(false);
	expect(prompt2).toHaveBeenCalledTimes(1);
});

it("never touches keyProtector when no signed approval candidate exists", async () => {
	const dir = makeTempDir();
	const botPath = join(dir, "custom.md");
	const content = "---\nid: custom\nname: Custom\n---\nHello.\n";
	writeFileSync(botPath, content);
	const payload = { botId: "custom", name: "Custom", sourcePath: botPath, sha256: sha256Text(content) };
	const { protector, isEncryptionAvailable, encryptString, decryptString } = makeMemoryProtector(true);
	const piBots = makePiBotsSource(() => [{ id: "custom", name: "Custom", path: botPath }]);

	const runtime = makeRuntime(dir, protector, piBots);
	const service = makeBotService(runtime);
	const listed = await service.list({});
	expect(listed[0]).toMatchObject({ id: "custom", approval: "pending", confirmedBefore: false });
	const detail = await service.get({ id: "custom" });
	expect(detail).toMatchObject({ id: "custom", approval: "pending", confirmedBefore: false });
	expect(await confirmViaBus(runtime, dir, payload)).toMatchObject({ approved: false });

	expect(isEncryptionAvailable).not.toHaveBeenCalled();
	expect(encryptString).not.toHaveBeenCalled();
	expect(decryptString).not.toHaveBeenCalled();
});

it("clears persisted signature record when BotService.remove deletes a custom bot", async () => {
	const dir = makeTempDir();
	const botPath = join(dir, "custom.md");
	const content = "---\nid: custom\nname: Custom\n---\nHello.\n";
	writeFileSync(botPath, content);
	const sha256 = sha256Text(content);
	const payload = { botId: "custom", name: "Custom", sourcePath: botPath, sha256 };
	const { protector } = makeMemoryProtector(true);
	let exists = true;
	const piBots = makePiBotsSource(() => (exists ? [{ id: "custom", name: "Custom", path: botPath }] : []));

	const runtime1 = makeRuntime(dir, protector, piBots);
	const service1 = makeBotService(runtime1);
	await service1.approve({ id: "custom", digest: sha256 });
	expect(runtime1.hasSignedCandidate(botPath, sha256)).toBe(true);

	expect(await service1.remove("custom")).toBe(true);
	exists = false;
	expect(runtime1.isConfirmed(botPath, sha256)).toBe(false);
	expect(runtime1.hasSignedCandidate(botPath, sha256)).toBe(false);

	const approvalsPath = join(droneDir(dir), BOT_APPROVALS_FILE);
	const persisted = JSON.parse(readFileSync(approvalsPath, "utf8")) as BotApprovalRecord;
	expect(persisted.approved[resolve(botPath)]).toBeUndefined();
	expect(persisted.signatures?.[resolve(botPath)]).toBeUndefined();

	// Re-creating the file at the same path after restart must require confirmation again.
	writeFileSync(botPath, content);
	expect(await confirmViaBus(makeRuntime(dir, protector, piBots), dir, payload)).toMatchObject({
		approved: false,
	});
});

it("evicts stale in-memory digest on overwrite, rejects symlink replay, and serializes concurrent writes", async () => {
	const dir = makeTempDir();
	const botA = join(dir, "custom.md");
	const botB = join(dir, "other.md");
	const [v1, v2, contentB] = [
		"---\nid: custom\nname: Custom\n---\nV1.\n",
		"---\nid: custom\nname: Custom\n---\nV2.\n",
		"---\nid: other\nname: Other\n---\nB.\n",
	];
	writeFileSync(botA, v1);
	writeFileSync(botB, contentB);
	const [sha1, sha2, shaB] = [sha256Text(v1), sha256Text(v2), sha256Text(contentB)];
	const { protector } = makeMemoryProtector(true);
	const runtime = makeRuntime(dir, protector);

	await runtime.rememberConfirmation(botA, sha1);
	writeFileSync(botA, v2);
	await runtime.rememberConfirmation(botA, sha2);
	expect(runtime.isConfirmed(botA, sha1)).toBe(false);
	expect(runtime.isConfirmed(join(dir, "sub", "..", "custom.md"), sha2)).toBe(true);

	const aliasPath = join(dir, "alias.md");
	symlinkSync(botA, aliasPath);
	expect(runtime.hasSignedCandidate(aliasPath, sha2)).toBe(false);
	expect(
		await confirmViaBus(makeRuntime(dir, protector), dir, {
			botId: "alias",
			name: "Alias",
			sourcePath: aliasPath,
			sha256: sha2,
		}),
	).toMatchObject({ approved: false });

	await Promise.all([runtime.rememberConfirmation(botA, sha2), runtime.rememberConfirmation(botB, shaB)]);
	const restarted = makeRuntime(dir, protector);
	expect(restarted.hasSignedCandidate(botA, sha2)).toBe(true);
	expect(restarted.hasSignedCandidate(botB, shaB)).toBe(true);
});

it("fails closed without crashing when keyProtector throws during recall or remember", async () => {
	const dir = makeTempDir();
	const botPath = join(dir, "custom.md");
	const content = "---\nid: custom\nname: Custom\n---\nHello.\n";
	writeFileSync(botPath, content);
	const sha256 = sha256Text(content);
	await makeRuntime(dir, makeMemoryProtector(true).protector).rememberConfirmation(botPath, sha256);

	const boom = () => {
		throw new Error("keychain crashed");
	};
	const brokenProtector: KeyProtector = {
		isEncryptionAvailable: boom,
		encryptString: boom,
		decryptString: boom,
	};
	const piBots = makePiBotsSource(() => [{ id: "custom", name: "Custom", path: botPath }]);
	const brokenRuntime = makeRuntime(dir, brokenProtector, piBots);
	expect(await brokenRuntime.recallConfirmed(botPath, sha256)).toBe(false);
	expect((await makeBotService(brokenRuntime).list({}))[0]).toMatchObject({
		id: "custom",
		approval: "pending",
		confirmedBefore: false,
	});
	// Interactive confirm still succeeds in-memory even when signing throws.
	const prompt = vi.fn(async () => true);
	expect(
		await confirmViaBus(
			brokenRuntime,
			dir,
			{ botId: "custom", name: "Custom", sourcePath: botPath, sha256 },
			prompt,
		),
	).toEqual({ approved: true });
	expect(brokenRuntime.isConfirmed(botPath, sha256)).toBe(true);
});

it("keeps BotApprovalStore write queue healthy after a failed disk write", async () => {
	const dir = makeTempDir();
	const store = new BotApprovalStore(dir);
	const [a, b, sa, sb] = [join(dir, "a.md"), join(dir, "b.md"), "a".repeat(64), "b".repeat(64)];
	const spy = vi.spyOn(JsonStore.prototype, "write").mockRejectedValueOnce(new Error("EACCES"));
	try {
		await Promise.all([store.remember(a, sa, "1".repeat(64)), store.remember(b, sb, "2".repeat(64))]);
	} finally {
		spy.mockRestore();
	}
	expect(store.hasSignedCandidate(a, sa)).toBe(false);
	expect(store.hasSignedCandidate(b, sb)).toBe(true);
});
