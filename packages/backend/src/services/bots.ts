import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	type BotApproveInput,
	type BotCapabilityPatch,
	type BotDetail,
	type BotDraft,
	type BotRunPage,
	type BotRunQuery,
	type BotScope,
	type BotSummary,
	type BotTarget,
	type CreateBotFromProposalInput,
	DEFAULT_BOT_MEMORY_ACCESS,
	type HandoffPage,
	type HandoffQuery,
	type HandoffRecord,
	PROTECTED_KNOWLEDGE_AGENTS,
	type ResetBotCapabilitiesInput,
	type SigningStatus,
} from "@drone/shared";
import { applyBotCapabilityPatch, resetBotCapabilityOverride } from "../bots/capability-overrides";
import { BOT_ID_PATTERN, generateBotId, MAIN_BOT_ID, SCOUT_BOT_ID, userBotsDir } from "../bots/catalog";
import { serializeDefinition, writeDefinitionFile } from "../bots/definition-file";
import type { BotHostRuntime } from "../bots/host-runtime";
import type { DispatchServicePort } from "../dispatch/service";
import type { PiBotsDefinition } from "../extensions/pi-bots-store";
import { filterByProjectDir } from "../project/project-path";
import type { ModelSettingsServicePort } from "../settings/models";
import { mapBotSummary, mapHandoffRecord, mapRunRecord } from "./bots-mappers";

const BOT_ID_RESERVED = "bot-id-reserved";
const BOT_MAIN_CANNOT_DISABLE = "bot-main-cannot-disable";

export interface HandoffServicePort {
	get(runId: string): Promise<HandoffRecord | null>;
	list(query: HandoffQuery): Promise<HandoffPage>;
	markHandled(runId: string): Promise<HandoffRecord>;
	onChanged(listener: (record: HandoffRecord) => void): () => void;
}

export interface BotServicePort {
	list(scope: BotScope): Promise<BotSummary[]>;
	get(target: BotTarget): Promise<BotDetail | null>;
	save(draft: BotDraft): Promise<BotDetail>;
	copyBuiltin(id: string): Promise<BotDetail>;
	remove(id: string): Promise<boolean>;
	approve(input: BotApproveInput): Promise<BotSummary>;
	runs(query: BotRunQuery): Promise<BotRunPage>;
	createFromProposal(input: CreateBotFromProposalInput): Promise<BotDetail>;
	updateCapabilities(patch: BotCapabilityPatch): Promise<BotDetail>;
	resetCapabilities(input: ResetBotCapabilitiesInput): Promise<BotDetail>;
	readonly handoffs: HandoffServicePort;
	readonly dispatch: DispatchServicePort;
	signingStatus(): Promise<SigningStatus>;
	resetSigningKey(): Promise<SigningStatus>;
}

type ModelOverrides = Pick<
	ModelSettingsServicePort,
	"getSubagentModel" | "setSubagentModel" | "getSubagentThinking" | "setSubagentThinking"
>;

export class BotService implements BotServicePort {
	readonly handoffs: HandoffServicePort;
	private readonly handoffListeners = new Set<(record: HandoffRecord) => void>();
	private readonly handledHandoffs = new Map<string, number>();

	constructor(
		private readonly bots: BotHostRuntime,
		private readonly models: ModelOverrides,
		readonly dispatch: DispatchServicePort,
		private readonly projectTrusted?: (cwd: string) => boolean,
	) {
		this.handoffs = {
			get: async (idOrRunId: string) => {
				const store = await this.bots.store();
				const agentDir = this.bots.agentDir();
				const found =
					store.readHandoff(idOrRunId, agentDir) ??
					store.listHandoffs({ runId: idOrRunId, limit: 1 }, agentDir)[0];
				if (!found) return null;
				const run = found.runId ? store.readRunRecord?.(found.runId, agentDir) : undefined;
				const mapped = mapHandoffRecord(found, run);
				const handledAt = this.handledHandoffs.get(mapped.handoffId);
				return handledAt && mapped.report
					? { ...mapped, handled: { at: handledAt, submittedAt: mapped.report.submittedAt } }
					: mapped;
			},
			list: async (query: HandoffQuery): Promise<HandoffPage> => {
				const store = await this.bots.store();
				const agentDir = this.bots.agentDir();
				const botId = "botId" in query ? query.botId : undefined;
				const all = store.listHandoffs({ ...(botId ? { botId } : {}) }, agentDir);
				const offset = query.offset ?? 0;
				const limit = query.limit ?? 50;
				const items = all.slice(offset, offset + limit).map((record) => {
					const run = record.runId ? store.readRunRecord?.(record.runId, agentDir) : undefined;
					return mapHandoffRecord(record, run);
				});
				return { handoffs: items, total: all.length, offset };
			},
			markHandled: async (idOrRunId: string) => {
				const record = await this.handoffs.get(idOrRunId);
				if (!record?.report) throw new Error(`handoff-not-found: ${idOrRunId}`);
				const at = Date.now();
				this.handledHandoffs.set(record.handoffId, at);
				const updated: HandoffRecord = {
					...record,
					handled: { at, submittedAt: record.report.submittedAt },
				};
				for (const listener of this.handoffListeners) listener(updated);
				return updated;
			},
			onChanged: (listener) => {
				this.handoffListeners.add(listener);
				return () => this.handoffListeners.delete(listener);
			},
		};
	}

	async list(scope: BotScope): Promise<BotSummary[]> {
		const roster = await this.readRoster(scope.cwd);
		await this.recallCandidates(roster);
		return roster.map((entry) => this.summary(entry));
	}

	async get(target: BotTarget): Promise<BotDetail | null> {
		const roster = await this.readRoster(target.cwd);
		const found = roster.find((entry) => entry.id === target.id);
		if (!found) return null;
		await this.recallCandidates([found]);
		return this.detail(found);
	}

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
		const roster = await this.readRoster(undefined);
		const current = draft.id ? roster.find((entry) => entry.id === draft.id) : undefined;
		const user = current?.sourceKind === "user" ? current : undefined;
		const id = draft.id ?? generateBotId();
		const path = user?.sourcePath ?? this.newPath(id);
		const content = serializeDefinition({ ...draft, id, name });
		await writeDefinitionFile(path, content);
		const store = await this.bots.store();
		await this.bots.rememberConfirmation(path, store.sha256Text(content));
		if (current && current.name !== name) await this.moveModelOverrides(current.name, name);
		return this.readBack(id);
	}

	async createFromProposal(input: CreateBotFromProposalInput): Promise<BotDetail> {
		const { draft } = input;
		const id = draft.id.trim();
		if (!BOT_ID_PATTERN.test(id)) throw new Error(`bot-id-invalid: ${id}`);
		const dir = userBotsDir(this.bots.agentDir());
		const targetPath = join(dir, `${id}.md`);
		if (existsSync(targetPath) && !input.overwrite) {
			throw new Error(`bot-already-exists: ${id}`);
		}
		return this.save({
			id,
			name: draft.name,
			description: draft.description,
			tools: draft.tools,
			skills: draft.skills,
			extensions: draft.extensions,
			...(draft.memory ? { memory: draft.memory } : {}),
			memoryAccess: {
				global: draft.memoryAccess.global ?? DEFAULT_BOT_MEMORY_ACCESS.global,
				project: draft.memoryAccess.project ?? DEFAULT_BOT_MEMORY_ACCESS.project,
			},
			permission: draft.permission,
			...(draft.avatar ? { avatar: draft.avatar } : {}),
			prompt: draft.body,
		});
	}

	async copyBuiltin(id: string): Promise<BotDetail> {
		const roster = await this.readRoster(undefined);
		const existing = roster.find((entry) => entry.id === id && entry.sourceKind === "user");
		if (existing) return this.detail(existing);
		const builtin = roster.find((entry) => entry.id === id && entry.sourceKind === "bundled");
		if (!builtin?.sourcePath) throw new Error(`bot-not-builtin: ${id} is not a bundled bot`);
		const content = await readFile(builtin.sourcePath, "utf8");
		const path = this.newPath(id);
		await writeDefinitionFile(path, content);
		const store = await this.bots.store();
		await this.bots.rememberConfirmation(path, store.sha256Text(content));
		return this.readBack(id);
	}

	async remove(id: string): Promise<boolean> {
		const roster = await this.readRoster(undefined);
		const entry = roster.find((candidate) => candidate.id === id && candidate.sourceKind === "user");
		if (!entry?.sourcePath) return false;
		await rm(entry.sourcePath);
		await this.bots.forgetConfirmation(entry.sourcePath);
		return !existsSync(entry.sourcePath);
	}

	async approve(input: BotApproveInput): Promise<BotSummary> {
		const roster = await this.readRoster(input.cwd);
		const entry = roster.find((candidate) => candidate.id === input.id && candidate.sourceKind !== "bundled");
		if (!entry?.sourcePath) throw new Error(`bot-not-found: ${input.id}`);
		const content = await readFile(entry.sourcePath, "utf8");
		const store = await this.bots.store();
		const digest = store.sha256Text(content);
		if (digest !== input.digest)
			throw new Error(`bot-definition-changed: ${input.id} changed after it was shown; review it again`);
		await this.bots.rememberConfirmation(entry.sourcePath, digest);
		const after = (await this.readRoster(input.cwd)).find((c) => c.sourcePath === entry.sourcePath);
		if (!after) throw new Error(`bot-not-found: ${input.id}`);
		return this.summary(after);
	}

	async signingStatus(): Promise<SigningStatus> {
		return { state: this.bots.signingKey.known() };
	}

	async resetSigningKey(): Promise<SigningStatus> {
		return { state: await this.bots.signingKey.reset() };
	}

	async runs(query: BotRunQuery): Promise<BotRunPage> {
		const store = await this.bots.store();
		const rawAll = store.listRunRecords({ to: query.botId }, this.bots.agentDir());
		const all =
			query.projectDir !== undefined
				? await filterByProjectDir(rawAll, query.projectDir, (r) => r.cwd)
				: rawAll;
		const offset = query.offset ?? 0;
		const limit = query.limit ?? 50;
		return {
			runs: all.slice(offset, offset + limit).map(mapRunRecord),
			total: all.length,
			offset,
		};
	}

	async updateCapabilities(patch: BotCapabilityPatch): Promise<BotDetail> {
		const roster = await this.readRoster(patch.cwd);
		const entry = roster.find((candidate) => candidate.id === patch.botId);
		if (!entry) throw new Error(`bot-not-found: ${patch.botId}`);
		if (entry.sourceKind === "project") {
			throw new Error(`bot-project-readonly: ${patch.botId}`);
		}
		if (entry.sourceKind === "bundled") {
			await applyBotCapabilityPatch(this.bots.agentDir(), patch, {
				isMain: entry.id === MAIN_BOT_ID,
				defaultSkills: [...new Set([...(entry.baseSkills ?? entry.skills), ...(entry.autoSkills ?? [])])],
				defaultExtensions: [...(entry.baseExtensions ?? entry.extensions)],
				...(entry.baseMcpServers?.length ? { defaultMcpServers: [...entry.baseMcpServers] } : {}),
			});
			const updated = await this.get({ id: patch.botId, ...(patch.cwd ? { cwd: patch.cwd } : {}) });
			if (!updated) throw new Error(`Bot capability override readback failed: ${patch.botId}`);
			return updated;
		}
		const detail = this.detail(entry);
		const applyDelta = (base: readonly string[], add?: readonly string[], remove?: readonly string[]) => {
			const next = new Set(base);
			for (const item of add ?? []) next.add(item);
			for (const item of remove ?? []) next.delete(item);
			return [...next];
		};
		const skills = applyDelta(detail.skills ?? [], patch.addSkills, patch.removeSkills);
		const extensions = applyDelta(detail.extensions ?? [], patch.addExtensions, patch.removeExtensions);
		const hasMcp = Boolean(
			detail.mcpServers || patch.addMcpServers?.length || patch.removeMcpServers?.length,
		);
		const mcpServers = hasMcp
			? applyDelta(detail.mcpServers ?? [], patch.addMcpServers, patch.removeMcpServers)
			: undefined;
		return this.save({
			id: detail.id,
			name: detail.name,
			description: detail.description,
			prompt: detail.prompt,
			tools: [...detail.tools],
			...(detail.model ? { model: detail.model } : {}),
			...(detail.memory ? { memory: detail.memory } : {}),
			...(detail.avatar ? { avatar: detail.avatar } : {}),
			enabled: detail.enabled,
			memoryAccess: detail.memoryAccess,
			permission: detail.permission,
			schedule: detail.schedule,
			...(detail.playbooks.length ? { playbooks: detail.playbooks } : {}),
			skills,
			extensions,
			...(mcpServers ? { mcpServers } : {}),
		});
	}

	async resetCapabilities(input: ResetBotCapabilitiesInput): Promise<BotDetail> {
		await resetBotCapabilityOverride(this.bots.agentDir(), input.botId);
		const updated = await this.get({ id: input.botId, ...(input.cwd ? { cwd: input.cwd } : {}) });
		if (!updated) throw new Error(`bot-not-found: ${input.botId}`);
		return updated;
	}

	private async readRoster(cwd?: string): Promise<PiBotsDefinition[]> {
		const trusted = Boolean(cwd && (this.projectTrusted ? this.projectTrusted(cwd) : true));
		return this.bots.readRoster({ cwd, projectTrusted: trusted });
	}

	private newPath(id: string): string {
		const dir = userBotsDir(this.bots.agentDir());
		const base = join(dir, `${id}.md`);
		return existsSync(base) ? join(dir, `${id}-${Date.now().toString(36)}.md`) : base;
	}

	private async readBack(id: string): Promise<BotDetail> {
		const entry = (await this.readRoster(undefined)).find(
			(candidate) => candidate.id === id && candidate.sourceKind === "user",
		);
		if (!entry) throw new Error(`Bot definition readback failed: ${id}`);
		return this.detail(entry);
	}

	private async moveModelOverrides(from: string, to: string): Promise<void> {
		const model = await this.models.getSubagentModel(from);
		if (model && !(await this.models.getSubagentModel(to))) await this.models.setSubagentModel(to, model);
		if (model) await this.models.setSubagentModel(from, null);
		const thinking = await this.models.getSubagentThinking(from);
		if (thinking && !(await this.models.getSubagentThinking(to)))
			await this.models.setSubagentThinking(to, thinking);
		if (thinking) await this.models.setSubagentThinking(from, null);
	}

	private async recallCandidates(entries: PiBotsDefinition[]): Promise<void> {
		for (const entry of entries) {
			if (entry.bundled || entry.verificationError || !entry.sourcePath || !entry.sha256) continue;
			if (this.bots.isConfirmed(entry.sourcePath, entry.sha256)) continue;
			if (!this.bots.hasSignedCandidate(entry.sourcePath, entry.sha256)) continue;
			await this.bots.recallConfirmed(entry.sourcePath, entry.sha256);
		}
	}

	private summary(entry: PiBotsDefinition): BotSummary {
		const overridesBuiltin = entry.sourceKind === "user" && this.bots.hasBundledId(entry.id);
		return mapBotSummary(
			entry,
			(sourcePath, sha256) => this.bots.isConfirmed(sourcePath, sha256),
			overridesBuiltin,
		);
	}

	private detail(entry: PiBotsDefinition): BotDetail {
		return { ...this.summary(entry), prompt: entry.prompt };
	}
}
