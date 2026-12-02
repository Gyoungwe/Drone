import { readdir, readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { type BotSource, PROTECTED_KNOWLEDGE_AGENTS } from "@drone/shared";
import { createLogger } from "../log";
import { BUILTIN_SCOUT, type SubagentDefinition } from "../tools/subagent/agents";
import { type BotApprovalRecord, BotApprovalStore } from "./approvals";
import { type BotMeta, botIssue, parseBotFile } from "./definition";
import {
	ANALYSIS_BOT_ID,
	bundledDigest,
	definitionDigest,
	KEYCHAIN_DRAFT_REASON,
	legacyBotId,
	MAIN_BOT_ID,
	REVIEW_BOT_ID,
	SCOUT_BOT_ID,
} from "./identity";

const log = createLogger("bot-catalog");

/** 名册里的一份定义：总带身份与状态。 */
export type BotEntry = SubagentDefinition & { bot: BotMeta };

/**
 * 随包自带定义：目录 + 主进程代码里（asar）编入的「文件名 → 摘要」清单。只有清单里有、摘要相符的
 * 文件才算自带；其余一律不当作自带（不可派发、不参与主 bot、带 bundled-unverified）。
 */
export interface BundledBots {
	dir: string;
	digests: Readonly<Record<string, string>>;
}

export interface BotCatalogOptions {
	cwd?: string;
	agentDir: string;
	bundled?: BundledBots;
	/** 本进程内用户确认过的（路径, 摘要）；缺省 = 没有确认。 */
	isConfirmed?: (path: string, digest: string) => boolean;
	/** 读项目里带的定义（`<cwd>/.pi/agents`）；调用方按项目信任或「只为看见」决定。 */
	includeProject: boolean;
	/** 这台电脑没有可用的系统钥匙串（交接记录签不了名）：分析与审核两个 bot 当草稿。 */
	keychainUnavailable?: boolean;
}

/**
 * 分析结果的复核要靠交接记录签名才核对得了（T666）：签名不可用时，分析与审核两个 bot
 * （按编号认，含用户的同编号复制件）当草稿，不可派发、不进子智能体列表。
 */
function draftWithoutKeychain(entry: BotEntry): BotEntry {
	const { bot } = entry;
	if (bot.idDerived || (bot.id !== ANALYSIS_BOT_ID && bot.id !== REVIEW_BOT_ID)) return entry;
	if (bot.state !== "ready" && bot.state !== "unapproved") return entry;
	const issues = bot.issues.filter((issue) => issue.code !== "needs-approval");
	return {
		...entry,
		bot: {
			...bot,
			state: "draft",
			issues: [...issues, botIssue("draft", { reason: KEYCHAIN_DRAFT_REASON })],
		},
	};
}

export const userBotsDir = (agentDir: string) => join(agentDir, "agents");
export const projectBotsDir = (cwd: string) => join(cwd, ".pi", "agents");

interface DefinitionFile {
	path: string;
	content: string;
}

async function readDefinitionFiles(dir: string): Promise<DefinitionFile[]> {
	let names: string[];
	try {
		names = (await readdir(dir, { withFileTypes: true }))
			.filter((item) => item.isFile() && item.name.endsWith(".md"))
			.map((item) => item.name)
			.sort((a, b) => a.localeCompare(b));
	} catch {
		return [];
	}
	const files: DefinitionFile[] = [];
	for (const name of names) {
		const path = join(dir, name);
		try {
			files.push({ path, content: await readFile(path, "utf8") });
		} catch (error) {
			log.warn("bot definition unreadable", path, { error: String(error) });
		}
	}
	return files;
}

interface EntryContext {
	record: BotApprovalRecord;
	isConfirmed: (path: string, digest: string) => boolean;
	projectRoot?: string;
}

function stateOf(issues: readonly unknown[], draft: boolean | undefined, approval: BotMeta["approval"]) {
	if (issues.length) return "invalid" as const;
	if (draft) return "draft" as const;
	return approval === "pending" ? ("unapproved" as const) : ("ready" as const);
}

function entryFromFile(file: DefinitionFile, source: BotSource, context: EntryContext): BotEntry {
	const parsed = parseBotFile(file.content);
	const digest = definitionDigest(file.content);
	const {
		id,
		memory,
		schedule,
		playbooks,
		avatar,
		draft,
		enabled,
		memoryAccess,
		permission,
		skills,
		extensions,
		...definition
	} = parsed.fields ?? {
		name: "",
		description: "",
		tools: [],
		systemPrompt: "",
	};
	const botId = id ?? legacyBotId(source, file.path, context.projectRoot);
	const approval =
		source === "builtin" ? "builtin" : context.isConfirmed(file.path, digest) ? "approved" : "pending";
	const issues = [...parsed.issues];
	const state = stateOf(issues, draft, approval);
	if (state === "draft") issues.push(botIssue("draft"));
	if (state === "unapproved") issues.push(botIssue("needs-approval"));
	return {
		...definition,
		source,
		path: file.path,
		bot: {
			id: botId,
			...(id ? {} : { idDerived: true as const }),
			...(memory ? { memory } : {}),
			...(schedule ? { schedule } : {}),
			...(playbooks ? { playbooks } : {}),
			...(avatar ? { avatar } : {}),
			...(draft ? { draft } : {}),
			...(enabled === false ? { enabled } : {}),
			...(memoryAccess ? { memoryAccess } : {}),
			...(permission ? { permission } : {}),
			...(skills ? { skills } : {}),
			...(extensions ? { extensions } : {}),
			state,
			issues,
			approval,
			...(source === "builtin" ? {} : { digest }),
			confirmedBefore: source !== "builtin" && context.record.approved[resolve(file.path)] === digest,
			main: botId === MAIN_BOT_ID,
			overridesBuiltin: false,
		},
	};
}

/** 随包目录里清单外或摘要不符的文件：不当作自带，按未确认的外来定义处理且不可确认。 */
function unverifiedBundled(entry: BotEntry): BotEntry {
	return {
		...entry,
		source: "user",
		bot: {
			...entry.bot,
			state: "invalid",
			approval: "pending",
			main: false,
			issues: [botIssue("bundled-unverified", { path: entry.path ?? "" })],
		},
	};
}

async function bundledLayer(bundled: BundledBots, context: EntryContext): Promise<BotEntry[][]> {
	const verified: BotEntry[] = [];
	const rejected: BotEntry[] = [];
	for (const file of await readDefinitionFiles(bundled.dir)) {
		const expected = bundled.digests[basename(file.path)];
		const entry = entryFromFile(file, "builtin", context);
		if (expected && expected === bundledDigest(file.content)) verified.push(entry);
		else rejected.push(unverifiedBundled(entry));
	}
	return [verified, rejected];
}

const scoutEntry = (): BotEntry => ({
	...BUILTIN_SCOUT,
	tools: [...BUILTIN_SCOUT.tools],
	bot: {
		id: SCOUT_BOT_ID,
		memory: "project",
		state: "ready",
		issues: [],
		approval: "builtin",
		confirmedBefore: false,
		main: false,
		overridesBuiltin: false,
	},
});

function markConflict(entry: BotEntry, winner: BotEntry, code: "id-conflict" | "name-conflict"): BotEntry {
	const params = { id: winner.bot.id, name: winner.name, path: winner.path ?? "" };
	return {
		...entry,
		bot: { ...entry.bot, state: "conflict", issues: [...entry.bot.issues, botIssue(code, params)] },
	};
}

/**
 * 合并规则（写死）：
 * - 来源优先级 自带 < 用户 < 项目：后者的同 id 或同名定义覆盖前者（用户级同 id 覆盖自带 = 复制成自己的）；
 * - 同一来源里两份定义 id 相同：按文件名排序取第一份，其余标为冲突、不可派发、带原因；
 *   只是名字相同（旧文件没有 id）：沿用旧规则，文件名靠后的覆盖靠前的，被覆盖的标为冲突；
 * - 没有名字的错误定义不参与覆盖，只出现在名册里；
 * - 四个受保护的知识身份名不可被占用，占用的定义标为冲突（name-reserved）。
 */
export function mergeBotLayers(layers: readonly BotEntry[][]): BotEntry[] {
	const merged: BotEntry[] = [];
	const rejected: BotEntry[] = [];
	for (const layer of layers) {
		const ids = new Map<string, BotEntry>();
		const names = new Map<string, BotEntry>();
		for (const entry of layer) {
			if (!entry.name) {
				rejected.push(entry);
				continue;
			}
			const sameId = ids.get(entry.bot.id);
			const sameName = names.get(entry.name);
			if (sameId) {
				rejected.push(markConflict(entry, sameId, "id-conflict"));
				continue;
			}
			if (sameName) {
				// Old rule for same-name files in one folder: the later file name wins.
				rejected.push(markConflict(sameName, entry, "name-conflict"));
				ids.delete(sameName.bot.id);
			}
			ids.set(entry.bot.id, entry);
			names.set(entry.name, entry);
			override(merged, entry);
		}
	}
	return [...merged, ...rejected].map(reserveProtectedNames);
}

function override(merged: BotEntry[], entry: BotEntry): void {
	const matches = merged
		.map((existing, index) => ({ existing, index }))
		.filter(({ existing }) => existing.bot.id === entry.bot.id || existing.name === entry.name);
	const first = matches[0];
	const overridesBuiltin =
		entry.source === "user" &&
		matches.some(({ existing }) => existing.source === "builtin" && existing.bot.id === entry.bot.id);
	const next = overridesBuiltin ? { ...entry, bot: { ...entry.bot, overridesBuiltin } } : entry;
	if (!first) {
		merged.push(next);
		return;
	}
	merged[first.index] = next;
	for (const { index } of matches.slice(1).reverse()) merged.splice(index, 1);
}

function reserveProtectedNames(entry: BotEntry): BotEntry {
	if (entry.source === "builtin" || !PROTECTED_KNOWLEDGE_AGENTS.some((agent) => agent.name === entry.name))
		return entry;
	return {
		...entry,
		bot: {
			...entry.bot,
			state: "conflict",
			issues: [...entry.bot.issues, botIssue("name-reserved", { name: entry.name })],
		},
	};
}

/** 加载名册：自带 scout → 随包自带（清单核对）→ 用户级 → 项目级（按选项），附确认状态。 */
export async function loadBotCatalog(options: BotCatalogOptions): Promise<BotEntry[]> {
	const context: EntryContext = {
		record: new BotApprovalStore(options.agentDir).read(),
		isConfirmed: options.isConfirmed ?? (() => false),
	};
	const layer = async (dir: string, source: BotSource, projectRoot?: string) =>
		(await readDefinitionFiles(dir)).map((file) => entryFromFile(file, source, { ...context, projectRoot }));
	const [bundled = [], unverified = []] = options.bundled ? await bundledLayer(options.bundled, context) : [];
	const layers = [
		[scoutEntry()],
		bundled,
		await layer(userBotsDir(options.agentDir), "user"),
		...(options.includeProject && options.cwd
			? [await layer(projectBotsDir(options.cwd), "project", options.cwd)]
			: []),
	];
	const merged = [...mergeBotLayers(layers), ...unverified];
	return options.keychainUnavailable ? merged.map(draftWithoutKeychain) : merged;
}

/** 只读随包自带、清单核对通过的那一层（复制自带定义、主 bot 回落时用）。 */
export async function loadBundledBots(bundled: BundledBots): Promise<BotEntry[]> {
	const context: EntryContext = { record: { v: 1, approved: {} }, isConfirmed: () => false };
	const [verified = []] = await bundledLayer(bundled, context);
	return verified;
}
