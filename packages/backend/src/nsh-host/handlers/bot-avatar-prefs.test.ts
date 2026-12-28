import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BotDetail, BotDraft } from "@drone/shared";
import { expect, it, onTestFinished, vi } from "vitest";
import { serializeDefinition, writeDefinitionFile } from "../../bots/definition-file";
import type { BotServicePort } from "../../services/bots";
import { parseFrontmatter } from "../../session-engine/sdk";
import { isAllowedMobileRpc } from "../mobile-gateway/policy";
import { preferences } from "../state";
import type { BotSquadronMember, DroneSettingsSnapshot, NshHostContext } from "../types";
import { resolveBotAvatar } from "./bot-models";
import { createBotOps } from "./bots";
import { createSettingsHandlers } from "./settings";

const sha256 = (buf: Buffer | string) => createHash("sha256").update(buf).digest("hex");

function makeBot(overrides: Partial<BotDetail>): BotDetail {
	return {
		id: "main",
		name: "main",
		description: "Main coordinator",
		source: "builtin",
		approval: "approved",
		confirmedBefore: true,
		state: "ready",
		issues: [],
		tools: ["read"],
		enabled: true,
		memoryAccess: { global: "readwrite", project: "readwrite" },
		permission: "ask",
		schedule: [],
		playbooks: [],
		working: false,
		main: false,
		overridesBuiltin: false,
		digest: "a".repeat(64),
		path: "/tmp/main.md",
		prompt: "# SOUL\nBot prompt.",
		...overrides,
	};
}

function buildInitialBotStore(
	botsDir: string,
	builtinMainPath: string,
	builtinMainDigest: string,
	customPath: string,
): Map<string, BotDetail> {
	return new Map<string, BotDetail>([
		[
			"main",
			makeBot({
				id: "main",
				name: "main",
				avatar: "bee",
				main: true,
				source: "builtin",
				path: builtinMainPath,
				digest: builtinMainDigest,
			}),
		],
		["literature", makeBot({ id: "literature", name: "literature", avatar: "butterfly", source: "builtin" })],
		["analysis", makeBot({ id: "analysis", name: "analysis", avatar: "beetle", source: "builtin" })],
		["review", makeBot({ id: "review", name: "review", avatar: "mantis", source: "builtin" })],
		["knowledge", makeBot({ id: "knowledge", name: "knowledge", avatar: "ant", source: "builtin" })],
		[
			"custom-lab",
			makeBot({
				id: "custom-lab",
				name: "蛋白组学助手",
				avatar: "beetle",
				source: "user",
				path: customPath,
				prompt: "You are a proteomics specialist.",
			}),
		],
		[
			"pending-bot",
			makeBot({
				id: "pending-bot",
				name: "待审助手",
				avatar: "ant",
				source: "user",
				approval: "pending",
				path: join(botsDir, "pending-bot.md"),
			}),
		],
		[
			"project-qc",
			makeBot({
				id: "project-qc",
				name: "项目质控",
				avatar: "butterfly",
				source: "project",
				approval: "pending",
				path: join(botsDir, "project-qc.md"),
			}),
		],
	]);
}

function createMockBotService(store: Map<string, BotDetail>) {
	const saveSpy = vi.fn(async (draft: BotDraft): Promise<BotDetail> => {
		const id = draft.id ?? "custom-lab";
		const prev = store.get(id);
		if (!prev) throw Error(`Unknown bot: ${id}`);
		const next: BotDetail = {
			...prev,
			...draft,
			id,
			avatar: draft.avatar,
			schedule: draft.schedule ?? prev.schedule,
			enabled: draft.enabled ?? prev.enabled,
		};
		const content = serializeDefinition({ ...next, id });
		if (prev.path) await writeDefinitionFile(prev.path, content);
		next.digest = sha256(content);
		store.set(id, next);
		return next;
	});
	const bots = {
		list: vi.fn(async () => [...store.values()].map(({ prompt: _p, ...summary }) => summary)),
		get: vi.fn(async ({ id }: { id: string }) => store.get(id) ?? null),
		save: saveSpy,
	} as unknown as BotServicePort;
	return { bots, saveSpy };
}

async function createTestHarness() {
	const dir = await mkdtemp(join(tmpdir(), "bot-avatar-prefs-"));
	const agentDir = join(dir, "agent");
	const botsDir = join(agentDir, "agents");
	await mkdir(botsDir, { recursive: true });
	onTestFinished(() => rm(dir, { recursive: true, force: true }));

	const builtinMainPath = join(botsDir, "builtin-main.md");
	const builtinMainContent = serializeDefinition({
		id: "main",
		name: "main",
		description: "主助手",
		avatar: "bee",
		tools: ["read"],
		prompt: "You are main.",
	});
	await writeDefinitionFile(builtinMainPath, builtinMainContent);
	const builtinMainDigest = sha256(builtinMainContent);

	const customPath = join(botsDir, "custom-lab.md");
	await writeDefinitionFile(
		customPath,
		serializeDefinition({
			id: "custom-lab",
			name: "蛋白组学助手",
			description: "自定义蛋白组学分析",
			avatar: "beetle",
			tools: ["read"],
			prompt: "You are a proteomics specialist.",
		}),
	);

	const store = buildInitialBotStore(botsDir, builtinMainPath, builtinMainDigest, customPath);
	const { bots, saveSpy } = createMockBotService(store);
	const ctx: NshHostContext = {
		backend: { bots },
		agentDir,
		defaultCwd: dir,
		workspaceRoots: new Set([dir]),
		emitEvent: () => undefined,
	};
	return {
		ctx,
		store,
		saveSpy,
		builtinMainPath,
		builtinMainContent,
		builtinMainDigest,
		customPath,
		botOps: createBotOps(ctx),
		settingsOps: createSettingsHandlers(ctx),
	};
}

it("returns resolved avatar and isBuiltin in ops.listBots (normalizing butterfly to dragonfly)", async () => {
	const { botOps } = await createTestHarness();
	const list = (await botOps["ops.listBots"]?.()) as BotSquadronMember[];
	const byId = new Map(list.map((m) => [m.id, m]));

	expect(byId.get("main")).toMatchObject({ avatar: "bee", isBuiltin: true });
	expect(byId.get("literature")).toMatchObject({ avatar: "dragonfly", isBuiltin: true });
	expect(byId.get("analysis")).toMatchObject({ avatar: "beetle", isBuiltin: true });
	expect(byId.get("review")).toMatchObject({ avatar: "mantis", isBuiltin: true });
	expect(byId.get("knowledge")).toMatchObject({ avatar: "ant", isBuiltin: true });
	expect(byId.get("custom-lab")).toMatchObject({ avatar: "beetle", isBuiltin: false });
	expect(byId.get("project-qc")).toMatchObject({ avatar: "dragonfly", isBuiltin: false });
	expect(resolveBotAvatar(makeBot({ id: "toString" }), {})).toBe("bee");
	expect(resolveBotAvatar(makeBot({ id: "constructor" }), {})).toBe("bee");
});

it("stores builtin and pending bot overrides in preferences without touching bundled .md or digest", async () => {
	const { ctx, store, saveSpy, builtinMainPath, builtinMainContent, builtinMainDigest, botOps } =
		await createTestHarness();

	const updated = (await botOps["ops.setBotAvatar"]?.("main", "mantis")) as BotSquadronMember;
	expect(updated).toMatchObject({ id: "main", avatar: "mantis", isBuiltin: true });
	expect(saveSpy).not.toHaveBeenCalled();

	const diskContent = await readFile(builtinMainPath, "utf8");
	expect(diskContent).toBe(builtinMainContent);
	expect(sha256(diskContent)).toBe(builtinMainDigest);
	expect(store.get("main")?.digest).toBe(builtinMainDigest);

	const listAfter = (await botOps["ops.listBots"]?.()) as BotSquadronMember[];
	expect(listAfter.find((m) => m.id === "main")?.avatar).toBe("mantis");
	expect((await preferences(ctx).read()).botAvatarOverrides).toEqual({ main: "mantis" });

	const pendingUpdated = (await botOps["ops.setBotAvatar"]?.("pending-bot", "bee")) as BotSquadronMember;
	expect(pendingUpdated).toMatchObject({ id: "pending-bot", avatar: "bee", isBuiltin: false });
	expect(saveSpy).not.toHaveBeenCalled();

	const restored = (await botOps["ops.setBotAvatar"]?.("main", null)) as BotSquadronMember;
	expect(restored).toMatchObject({ id: "main", avatar: "bee", isBuiltin: true });
	expect((await preferences(ctx).read()).botAvatarOverrides).toEqual({ "pending-bot": "bee" });
});

it("atomically writes and clears YAML frontmatter avatar for user custom bots", async () => {
	const { ctx, saveSpy, customPath, botOps } = await createTestHarness();
	await preferences(ctx).update((old) => ({
		...old,
		botAvatarOverrides: { "custom-lab": "ant" },
	}));

	const updated = (await botOps["ops.setBotAvatar"]?.("custom-lab", "dragonfly")) as BotSquadronMember;
	expect(updated).toMatchObject({ id: "custom-lab", avatar: "dragonfly", isBuiltin: false });
	expect(saveSpy).toHaveBeenCalledTimes(1);

	const parsedAfterSet = parseFrontmatter(await readFile(customPath, "utf8"));
	expect(parsedAfterSet.frontmatter.avatar).toBe("dragonfly");
	expect((await preferences(ctx).read()).botAvatarOverrides?.["custom-lab"]).toBeUndefined();

	const cleared = (await botOps["ops.setBotAvatar"]?.("custom-lab", null)) as BotSquadronMember;
	expect(cleared).toMatchObject({ id: "custom-lab", avatar: "bee", isBuiltin: false });
	const parsedAfterClear = parseFrontmatter(await readFile(customPath, "utf8"));
	expect(parsedAfterClear.frontmatter.avatar).toBeUndefined();
	expect(parsedAfterClear.frontmatter.name).toBe("蛋白组学助手");
	expect(parsedAfterClear.frontmatter.tools).toEqual(["read"]);
	expect(parsedAfterClear.body.trim()).toBe("You are a proteomics specialist.");
});

it("fails closed on invalid avatar values, unknown botId, and prototype pollution keys", async () => {
	const { saveSpy, botOps } = await createTestHarness();
	const setAvatar = botOps["ops.setBotAvatar"];
	if (!setAvatar) throw Error("Missing ops.setBotAvatar handler");

	for (const badAvatar of [
		"../../etc/passwd",
		"<script>alert(1)</script>",
		"unknown",
		"butterfly",
		"BEE",
		"__proto__",
		"",
		123,
		{},
	]) {
		await expect(setAvatar("main", badAvatar)).rejects.toMatchObject({ code: "INVALID_ARGS" });
	}
	await expect(setAvatar("non-existent-bot", "bee")).rejects.toMatchObject({ code: "NOT_FOUND" });
	for (const badBotId of [
		"__proto__",
		"constructor",
		"prototype",
		"",
		"   ",
		null,
		123,
		["main"],
		{ toString: () => "main" },
		Object.create(null),
	]) {
		await expect(setAvatar(badBotId, "bee")).rejects.toMatchObject({ code: "INVALID_ARGS" });
	}
	await expect(setAvatar("project-qc", "mantis")).rejects.toMatchObject({ code: "INVALID_ARGS" });
	expect(saveSpy).not.toHaveBeenCalled();
});

it("persists botAvatarStyle and botAvatarLiveEyes via settings.patch without leaking botAvatarOverrides", async () => {
	const { botOps, settingsOps } = await createTestHarness();
	await botOps["ops.setBotAvatar"]?.("main", "mantis");

	const patched = (await settingsOps["settings.patch"]?.({
		botAvatarStyle: "sticker",
		botAvatarLiveEyes: false,
	})) as DroneSettingsSnapshot & Record<string, unknown>;
	expect(patched).toMatchObject({ botAvatarStyle: "sticker", botAvatarLiveEyes: false });
	expect("botAvatarOverrides" in patched).toBe(false);

	const fetched = (await settingsOps["settings.get"]?.()) as DroneSettingsSnapshot & Record<string, unknown>;
	expect(fetched).toMatchObject({ botAvatarStyle: "sticker", botAvatarLiveEyes: false });
	expect("botAvatarOverrides" in fetched).toBe(false);

	await expect(settingsOps["settings.patch"]?.({ botAvatarStyle: "neon" })).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
	await expect(settingsOps["settings.patch"]?.({ botAvatarLiveEyes: "yes" })).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
	await expect(
		settingsOps["settings.patch"]?.({ botAvatarOverrides: { main: "ant" } }),
	).rejects.toMatchObject({ code: "INVALID_ARGS" });
	for (const badPatch of [null, 123, true, "", [], JSON.parse('{"__proto__":{"botAvatarStyle":"led"}}')]) {
		await expect(settingsOps["settings.patch"]?.(badPatch)).rejects.toMatchObject({ code: "INVALID_ARGS" });
	}
	await expect(
		settingsOps["settings.patch"]?.({ autoCompact: false, fastBrainEnabled: "yes" }),
	).rejects.toMatchObject({ code: "INVALID_ARGS" });

	const afterRejected = (await settingsOps["settings.get"]?.()) as DroneSettingsSnapshot;
	expect(afterRejected).toMatchObject({
		autoCompact: true,
		botAvatarStyle: "sticker",
		botAvatarLiveEyes: false,
	});
});

it("blocks ops.setBotAvatar in mobile gateway policy for both readonly and collaborate modes", () => {
	expect(isAllowedMobileRpc("readonly", "ops.setBotAvatar")).toBe(false);
	expect(isAllowedMobileRpc("collaborate", "ops.setBotAvatar")).toBe(false);
	expect(isAllowedMobileRpc("readonly", "ops.listBots")).toBe(true);
});
