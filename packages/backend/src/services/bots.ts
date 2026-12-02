import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	type BotApproveInput,
	type BotDetail,
	type BotDraft,
	type BotRunPage,
	type BotRunQuery,
	type BotScope,
	type BotSummary,
	type BotTarget,
	PROTECTED_KNOWLEDGE_AGENTS,
	type SigningStatus,
} from "@drone/shared";
import { BotApprovalStore } from "../bots/approvals";
import { type BotEntry, loadBundledBots, userBotsDir } from "../bots/catalog";
import { botEnabled, botMemoryAccess, botPermission } from "../bots/definition";
import { serializeDefinition, writeDefinitionFile } from "../bots/definition-file";
import { BOT_ID_PATTERN, definitionDigest, generateBotId, MAIN_BOT_ID, SCOUT_BOT_ID } from "../bots/identity";
import type { BotRuntime } from "../bots/runtime";
import type { DispatchServicePort } from "../dispatch/service";
import type { HandoffServicePort } from "../handoffs/recorder";
import type { ModelSettingsServicePort } from "../settings/models";

/** 原因码：经名册保存的定义不能用宿主保留的编号（今天只有 scout）。 */
export const BOT_ID_RESERVED = "bot-id-reserved";
/** 原因码：主 bot 就是对话本身，不能停用。 */
export const BOT_MAIN_CANNOT_DISABLE = "bot-main-cannot-disable";

/** 渲染端 Bot 页的宿主边界（只经主进程 IPC 到达；没有任何模型工具或插件能力指向它）。 */
export interface BotServicePort {
	list(scope: BotScope): Promise<BotSummary[]>;
	get(target: BotTarget): Promise<BotDetail | null>;
	save(draft: BotDraft): Promise<BotDetail>;
	copyBuiltin(id: string): Promise<BotDetail>;
	remove(id: string): Promise<boolean>;
	approve(input: BotApproveInput): Promise<BotSummary>;
	runs(query: BotRunQuery): Promise<BotRunPage>;
	/** 交接记录（任务书与回报）：按运行 id 取、分页列出、标记闸门引用、变化订阅。 */
	readonly handoffs: HandoffServicePort;
	/** 宿主分派器（T663）：留痕、追赶摘要、日程、睡醒核对。 */
	readonly dispatch: DispatchServicePort;
	/** 宿主签名是否可用及原因（T671：界面据此说明钥匙串或密钥文件的问题）。 */
	signingStatus(): Promise<SigningStatus>;
	/** 用户二次确认后重置签名密钥：已有交接记录全部无法核对。 */
	resetSigningKey(): Promise<SigningStatus>;
}

type ModelOverrides = Pick<
	ModelSettingsServicePort,
	"getSubagentModel" | "setSubagentModel" | "getSubagentThinking" | "setSubagentThinking"
>;

export class BotService implements BotServicePort {
	readonly handoffs: HandoffServicePort;

	constructor(
		private readonly bots: BotRuntime,
		private readonly models: ModelOverrides,
		readonly dispatch: DispatchServicePort,
	) {
		this.handoffs = bots.handoffs;
	}

	async list(scope: BotScope): Promise<BotSummary[]> {
		return (await this.bots.catalog(scope.cwd, !!scope.cwd)).map((entry) => this.summary(entry));
	}

	async get(target: BotTarget): Promise<BotDetail | null> {
		const entry = await this.find(target.id, target.cwd);
		return entry ? this.detail(entry) : null;
	}

	/** 新建或修改用户级定义；保存即用户确认这份内容。改名时把按名字存的模型覆盖迁到新名字。 */
	async save(draft: BotDraft): Promise<BotDetail> {
		const name = draft.name.trim();
		if (!name) throw new Error("bot-name-missing: a bot needs a name");
		if (PROTECTED_KNOWLEDGE_AGENTS.some((agent) => agent.name === name))
			throw new Error(`bot-name-reserved: "${name}" is a protected knowledge identity`);
		if (draft.id !== undefined && !BOT_ID_PATTERN.test(draft.id))
			throw new Error(`bot-id-invalid: ${draft.id}`);
		if (draft.id === SCOUT_BOT_ID)
			throw new Error(`${BOT_ID_RESERVED}: "${SCOUT_BOT_ID}" is the host's built-in scout`);
		if (draft.id === MAIN_BOT_ID && draft.enabled === false)
			throw new Error(
				`${BOT_MAIN_CANNOT_DISABLE}: the main bot is the conversation itself and cannot be disabled`,
			);
		const catalog = await this.bots.catalog(undefined, false);
		const current = draft.id ? catalog.find((entry) => entry.bot.id === draft.id) : undefined;
		const user = current?.source === "user" ? current : undefined;
		const id = draft.id ?? generateBotId();
		const path = user?.path ?? this.newPath(id);
		const content = serializeDefinition({
			...draft,
			id,
			name,
			...(user?.mcpAccess ? { mcpAccess: user.mcpAccess } : {}),
			...(user?.bot.draft ? { draft: true } : {}),
		});
		await writeDefinitionFile(path, content);
		await this.bots.confirm(path, definitionDigest(content));
		if (current && current.name !== name) await this.moveModelOverrides(current.name, name);
		return this.readBack(id);
	}

	/** 复制自带定义成同 id 的用户级定义（覆盖自带；删掉自己的就回到自带的）。 */
	async copyBuiltin(id: string): Promise<BotDetail> {
		const catalog = await this.bots.catalog(undefined, false);
		const existing = catalog.find((entry) => entry.bot.id === id && entry.source === "user");
		if (existing) return this.detail(existing);
		const builtin = await this.builtinEntry(id);
		if (!builtin?.path) throw new Error(`bot-not-builtin: ${id} is not a bundled bot`);
		const content = await readFile(builtin.path, "utf8");
		const path = this.newPath(id);
		await writeDefinitionFile(path, content);
		await this.bots.confirm(path, definitionDigest(content));
		return this.readBack(id);
	}

	async remove(id: string): Promise<boolean> {
		const entry = (await this.bots.catalog(undefined, false)).find(
			(candidate) => candidate.bot.id === id && candidate.source === "user",
		);
		if (!entry?.path) return false;
		await rm(entry.path);
		await this.approvals().forget(entry.path);
		return !existsSync(entry.path);
	}

	/** 在本进程内确认一份用户级 / 项目级定义：只确认界面看到的那份内容（摘要不一致就拒绝）。 */
	async approve(input: BotApproveInput): Promise<BotSummary> {
		const catalog = await this.bots.catalog(input.cwd, !!input.cwd);
		const entry = catalog.find(
			(candidate) => candidate.bot.id === input.id && candidate.source !== "builtin",
		);
		if (!entry?.path) throw new Error(`bot-not-found: ${input.id}`);
		if (entry.bot.issues.some((issue) => issue.code === "bundled-unverified"))
			throw new Error(
				`bot-bundled-unverified: ${input.id} is not a shipped definition and cannot be confirmed`,
			);
		const content = await readFile(entry.path, "utf8");
		if (definitionDigest(content) !== input.digest)
			throw new Error(`bot-definition-changed: ${input.id} changed after it was shown; review it again`);
		await this.bots.confirm(entry.path, input.digest);
		const after = (await this.bots.catalog(input.cwd, !!input.cwd)).find(
			(candidate) => candidate.path === entry.path,
		);
		if (!after) throw new Error(`bot-not-found: ${input.id}`);
		return this.summary(after);
	}

	/** 只报已知结果，不为查询去碰钥匙串（打开 Bot 页、设置页时调用）；没用过签名时是 unknown。 */
	async signingStatus(): Promise<SigningStatus> {
		return { state: this.bots.signingKey.known() };
	}

	async resetSigningKey(): Promise<SigningStatus> {
		return { state: await this.bots.signingKey.reset() };
	}

	runs(query: BotRunQuery): Promise<BotRunPage> {
		return this.bots.index().list(query.botId, query.offset ?? 0, query.limit ?? 50);
	}

	private approvals(): BotApprovalStore {
		return new BotApprovalStore(this.bots.agentDir());
	}

	private newPath(id: string): string {
		const dir = userBotsDir(this.bots.agentDir());
		const base = join(dir, `${id}.md`);
		return existsSync(base) ? join(dir, `${id}-${Date.now().toString(36)}.md`) : base;
	}

	private async builtinEntry(id: string): Promise<BotEntry | undefined> {
		const bundled = this.bots.bundled();
		return bundled ? (await loadBundledBots(bundled)).find((entry) => entry.bot.id === id) : undefined;
	}

	private async readBack(id: string): Promise<BotDetail> {
		const entry = (await this.bots.catalog(undefined, false)).find(
			(candidate) => candidate.bot.id === id && candidate.source === "user",
		);
		if (!entry) throw new Error(`Bot definition readback failed: ${id}`);
		return this.detail(entry);
	}

	private async find(id: string, cwd?: string): Promise<BotEntry | undefined> {
		return (await this.bots.catalog(cwd, !!cwd)).find((entry) => entry.bot.id === id);
	}

	/** 改名：按名字存的模型 / 思考覆盖跟着挪到新名字（键的语义不变，知识插件按名字调用不受影响）。 */
	private async moveModelOverrides(from: string, to: string): Promise<void> {
		const model = await this.models.getSubagentModel(from);
		if (model && !(await this.models.getSubagentModel(to))) await this.models.setSubagentModel(to, model);
		if (model) await this.models.setSubagentModel(from, null);
		const thinking = await this.models.getSubagentThinking(from);
		if (thinking && !(await this.models.getSubagentThinking(to)))
			await this.models.setSubagentThinking(to, thinking);
		if (thinking) await this.models.setSubagentThinking(from, null);
	}

	private summary(entry: BotEntry): BotSummary {
		const bot = entry.bot;
		return {
			id: bot.id,
			name: entry.name,
			description: entry.description,
			source: entry.source,
			...(bot.avatar ? { avatar: bot.avatar } : {}),
			approval: bot.approval,
			confirmedBefore: bot.confirmedBefore,
			state: bot.state,
			issues: bot.issues,
			...(entry.model ? { model: entry.model } : {}),
			tools: [...entry.tools],
			...(bot.memory ? { memory: bot.memory } : {}),
			enabled: botEnabled(bot),
			memoryAccess: botMemoryAccess(bot),
			permission: botPermission(bot),
			...(entry.mcpServers?.length ? { mcpServers: [...entry.mcpServers] } : {}),
			...(bot.skills ? { skills: [...bot.skills] } : {}),
			...(bot.extensions ? { extensions: [...bot.extensions] } : {}),
			schedule: bot.schedule ?? [],
			playbooks: bot.playbooks ?? [],
			working: this.bots.runs.isWorking(bot.id),
			main: bot.main,
			overridesBuiltin: bot.overridesBuiltin,
			...(bot.digest ? { digest: bot.digest } : {}),
			...(entry.path ? { path: entry.path } : {}),
		};
	}

	private detail(entry: BotEntry): BotDetail {
		return { ...this.summary(entry), prompt: entry.systemPrompt };
	}
}
