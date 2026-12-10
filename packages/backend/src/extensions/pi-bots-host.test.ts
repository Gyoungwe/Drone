import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { bundledDigest } from "../bots/catalog";
import { BotHostRuntime } from "../bots/host-runtime";
import { attachPiBotsHostListeners, PI_BOTS_EVENTS } from "../extensions/pi-bots-host";
import { PermissionGate } from "../permissions/gate";
import { resolveChildPermissionMode } from "../tools/subagent/child-permission-context";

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

it("caps ordinary and ACP child permission at the parent's effective mode", () => {
	const request = { permission: "full" as const, depth: 1, parentHasUser: true, parentSessionId: "parent" };
	expect(resolveChildPermissionMode(request, () => "default")).toBe("default");
	expect(resolveChildPermissionMode(request, () => "fullAccess")).toBe("fullAccess");
	expect(resolveChildPermissionMode({ ...request, permission: "ask" }, () => "fullAccess")).toBe("default");
	expect(resolveChildPermissionMode({ ...request, depth: 2 }, () => "fullAccess")).toBe("default");
	expect(
		resolveChildPermissionMode(request, () => {
			throw new Error("parent session disappeared");
		}),
	).toBe("default");
	// The child runner feeds this one effective result to both the ordinary permission extension and ACP.
	const effectiveMode = resolveChildPermissionMode(request, () => "fullAccess");
	expect({ ordinary: effectiveMode, acp: effectiveMode }).toEqual({
		ordinary: "fullAccess",
		acp: "fullAccess",
	});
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
	expect(await request(bus, PI_BOTS_EVENTS.bundledVerify, { path: botFile, sha256: digest })).toEqual({
		verified: true,
		ok: true,
	});
	expect(
		await request(bus, PI_BOTS_EVENTS.bundledVerify, { path: botFile, sha256: "0".repeat(64) }),
	).toMatchObject({ verified: false, ok: false });
	// Path traversal and symlink escape fail closed even with a valid digest.
	expect(
		await request(bus, PI_BOTS_EVENTS.bundledVerify, {
			path: join(dir, "..", "outside.md"),
			sha256: digest,
		}),
	).toMatchObject({ verified: false, ok: false });
	const outsideDir = makeTempDir();
	const outsideFile = join(outsideDir, "escaped.md");
	writeFileSync(outsideFile, content);
	const symlinkBot = join(dir, "analysis.md");
	symlinkSync(outsideFile, symlinkBot);
	const botsWithSymlink = new BotHostRuntime({
		agentDir: () => dir,
		bundled: () => ({ dir, digests: { "analysis.md": digest, "review.md": digest } }),
	});
	expect(botsWithSymlink.verifyBundled(symlinkBot, digest)).toMatchObject({ ok: false });
	// 1-byte tamper on disk fails closed even if caller passes old digest.
	writeFileSync(botFile, `${content} `);
	expect(await request(bus, PI_BOTS_EVENTS.bundledVerify, { path: botFile, sha256: digest })).toMatchObject({
		verified: false,
		ok: false,
	});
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

it("rejects same-directory symlink aliases and mismatched botId on bundled.verify/v1", async () => {
	const dir = makeTempDir();
	const botFile = join(dir, "review.md");
	const content = "---\nid: review\nname: review\n---\nReview prompt.\n";
	writeFileSync(botFile, content);
	const digest = bundledDigest(content);
	const sameDirAlias = join(dir, "alias.md");
	symlinkSync(botFile, sameDirAlias);
	const bots = new BotHostRuntime({
		agentDir: () => dir,
		bundled: () => ({ dir, digests: { "alias.md": digest, "review.md": digest } }),
	});
	expect(bots.verifyBundled(sameDirAlias, digest)).toMatchObject({ ok: false });
	const bus = createEventBus();
	const detach = attachPiBotsHostListeners(bus, {
		bots,
		cwd: dir,
		getModelRuntime: async () => ({}) as never,
		getSubagentModel: async () => undefined,
		projectTrusted: () => true,
	});
	expect(
		await request(bus, PI_BOTS_EVENTS.bundledVerify, { botId: "analysis", path: botFile, sha256: digest }),
	).toMatchObject({ verified: false, ok: false });
	expect(
		await request(bus, PI_BOTS_EVENTS.bundledVerify, { botId: "review", path: botFile, sha256: digest }),
	).toEqual({ verified: true, ok: true });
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
	// Test real @gyoungwe/pi-bots flat handoff.sign/v1 payload shape -> verifies via handoff.verify/v1 payload!
	const signed = (await request(bus, PI_BOTS_EVENTS.handoffSign, {
		handoffId: payload.id,
		runId: payload.runId,
		botId: payload.botId,
		verdict: payload.verdict,
		isReview: true,
		reviewedFiles: payload.reviewedFiles,
	})) as {
		signed: boolean;
		signature?: string;
		keyId?: string;
	};
	expect(signed.signed).toBe(true);
	expect(signed.keyId).toBe("host-keychain");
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

it("enforces explicit confirmation on approval.confirm/v1 (unattended fail-closed & no same-title bypass)", async () => {
	const dir = makeTempDir();
	const bots = new BotHostRuntime({ agentDir: () => dir });
	const seenMetas: Array<{ explicit?: boolean; kind?: string }> = [];
	// Gate with canAsk() === false simulates unattended/background run.
	const unattended = new PermissionGate(
		() => {
			throw new Error("must not prompt when canAsk is false");
		},
		undefined,
		() => false,
	);
	const bus1 = createEventBus();
	attachPiBotsHostListeners(bus1, {
		bots,
		cwd: dir,
		getModelRuntime: async () => ({}) as never,
		getSubagentModel: async () => undefined,
		projectTrusted: () => true,
		confirm: (title, msg, meta) => {
			seenMetas.push(meta ?? {});
			return unattended.confirm(title, msg, meta);
		},
	});
	const res1 = await request(bus1, PI_BOTS_EVENTS.approvalConfirm, {
		botId: "custom",
		name: "Helper",
		sourcePath: join(dir, "custom.md"),
		sourceKind: "user",
		sha256: "a".repeat(64),
		tools: ["read"],
		prompt: "Hello",
	});
	expect(res1).toMatchObject({ approved: false });
	expect(seenMetas[0]).toMatchObject({ kind: "bot-definition", explicit: true });

	// Interactive gate: even if user clicked allowSession on first digest, modified sha256 MUST re-prompt!
	let promptCount = 0;
	const interactive = new PermissionGate((req) => {
		promptCount += 1;
		interactive.respond(req.id, promptCount === 1 ? "allowSession" : "deny");
	});
	const bus2 = createEventBus();
	attachPiBotsHostListeners(bus2, {
		bots,
		cwd: dir,
		getModelRuntime: async () => ({}) as never,
		getSubagentModel: async () => undefined,
		projectTrusted: () => true,
		confirm: (title, msg, meta) => interactive.confirm(title, msg, meta),
	});
	const first = await request(bus2, PI_BOTS_EVENTS.approvalConfirm, {
		botId: "custom",
		name: "Helper",
		sourcePath: join(dir, "custom.md"),
		sourceKind: "user",
		sha256: "b".repeat(64),
		tools: ["read"],
		prompt: "v1",
	});
	expect(first).toEqual({ approved: true });
	const tampered = await request(bus2, PI_BOTS_EVENTS.approvalConfirm, {
		botId: "custom",
		name: "Helper",
		sourcePath: join(dir, "custom.md"),
		sourceKind: "user",
		sha256: "c".repeat(64),
		tools: ["read"],
		prompt: "v2 tampered",
	});
	expect(tampered).toMatchObject({ approved: false });
	expect(promptCount).toBe(2);
});

it("rejects blank sourcePath/sha256 and deduplicates concurrent approval.confirm/v1 prompts", async () => {
	const dir = makeTempDir();
	const bots = new BotHostRuntime({ agentDir: () => dir });
	let release!: (ok: boolean) => void;
	const confirm = vi.fn(
		() =>
			new Promise<boolean>((resolveConfirm) => {
				release = resolveConfirm;
			}),
	);
	const bus = createEventBus();
	const detach = attachPiBotsHostListeners(bus, {
		bots,
		cwd: dir,
		getModelRuntime: async () => ({}) as never,
		getSubagentModel: async () => undefined,
		projectTrusted: () => true,
		confirm,
	});
	try {
		expect(
			await request(bus, PI_BOTS_EVENTS.approvalConfirm, {
				botId: "custom",
				sourcePath: "   ",
				sha256: "   ",
			}),
		).toMatchObject({ approved: false });

		const base = {
			botId: "custom",
			name: "Helper",
			sourcePath: join(dir, "custom.md"),
			sourceKind: "user",
			sha256: "d".repeat(64),
			tools: ["read"],
			prompt: "Hello",
		};
		const p1 = request(bus, PI_BOTS_EVENTS.approvalConfirm, base);
		const p2 = request(bus, PI_BOTS_EVENTS.approvalConfirm, base);
		await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
		release(true);
		expect(await Promise.all([p1, p2])).toEqual([{ approved: true }, { approved: true }]);
		expect(confirm).toHaveBeenCalledTimes(1);
	} finally {
		detach();
	}
});

it("clears in-flight entry on rejection/throw and refuses stale approval after concurrent update or forget", async () => {
	const dir = makeTempDir();
	const bots = new BotHostRuntime({ agentDir: () => dir });
	const botPath = join(dir, "custom.md");
	const sha1 = "1".repeat(64);
	const sha2 = "2".repeat(64);
	let releasePrompt!: (ok: boolean) => void;
	const confirm = vi
		.fn<() => Promise<boolean>>()
		.mockRejectedValueOnce(new Error("dialog closed"))
		.mockImplementation(
			() =>
				new Promise<boolean>((resolveConfirm) => {
					releasePrompt = resolveConfirm;
				}),
		);
	const bus = createEventBus();
	const detach = attachPiBotsHostListeners(bus, {
		bots,
		cwd: dir,
		getModelRuntime: async () => ({}) as never,
		getSubagentModel: async () => undefined,
		projectTrusted: () => true,
		confirm,
	});
	try {
		const base = {
			botId: "custom",
			name: "Helper",
			sourcePath: botPath,
			sourceKind: "user",
			sha256: sha1,
			tools: ["read"],
			prompt: "v1",
		};
		// First prompt throws -> inFlight cleared so retry re-prompts.
		expect(await request(bus, PI_BOTS_EVENTS.approvalConfirm, base)).toMatchObject({ approved: false });
		expect(confirm).toHaveBeenCalledTimes(1);

		// While v1 prompt is open, bot is saved as v2 -> accepting stale v1 prompt must not overwrite v2.
		const staleSave = request(bus, PI_BOTS_EVENTS.approvalConfirm, base);
		await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
		await bots.rememberConfirmation(botPath, sha2);
		releasePrompt(true);
		expect(await staleSave).toMatchObject({ approved: false });
		expect(bots.isConfirmed(botPath, sha2)).toBe(true);
		expect(bots.isConfirmed(botPath, sha1)).toBe(false);

		// While v1 prompt is open, bot is forgotten/removed -> accepting stale prompt must not resurrect approval.
		const staleForget = request(bus, PI_BOTS_EVENTS.approvalConfirm, base);
		await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(3));
		await bots.forgetConfirmation(botPath);
		releasePrompt(true);
		expect(await staleForget).toMatchObject({ approved: false });
		expect(bots.isConfirmed(botPath, sha1)).toBe(false);
	} finally {
		detach();
	}
});
