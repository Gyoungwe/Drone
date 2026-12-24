import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	computeAutoMatchedSkillsByBot,
	isBuiltinSpecialistBotId,
	type SkillAutoMapInput,
} from "@drone/shared";
import type { PiBotsDefinition, PiBotsStoreLibrary, PiBotsStoreSource } from "../extensions/pi-bots-store";
import { createSkillDomainResolver } from "../services/skill-domain-resolver";
import { createSkillRepositoryResolver } from "../services/skill-repository-url";
import { getAgentDir } from "../session-engine/engine";
import { loadSkills } from "../session-engine/sdk";
import { HOST_SIGNING_KEY_FILE, HostSigningKey, type KeyProtector } from "../storage/host-signing-key";
import { BotApprovalStore, BotConfirmations } from "./approvals";
import { readBotCapabilityOverridesSync, resolveEffectiveBotCapabilities } from "./capability-overrides";
import {
	type BundledBots,
	type BundledVerifyResult,
	MAIN_BOT_ID,
	userBotsDir,
	verifyBundledBotDigest,
} from "./catalog";
import { HandoffSigning } from "./signature";

const PROTECTED_BUNDLED_BOT_IDS = ["main", "analysis", "knowledge", "literature", "review"];
const PROTECTED_BUNDLED_BOT_ID_SET = new Set(PROTECTED_BUNDLED_BOT_IDS);

function readUserProtectedOverrides(
	agentDir: string,
	store: PiBotsStoreLibrary,
): Map<string, PiBotsDefinition> {
	const dir = userBotsDir(agentDir);
	const overrides = new Map<string, PiBotsDefinition>();
	if (!existsSync(dir)) return overrides;
	const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
		const sourcePath = join(dir, entry.name);
		const raw = readFileSync(sourcePath, "utf8");
		const parsed = store.parseBotMarkdown(raw, { sourceKind: "user", sourcePath, bundled: false });
		if (PROTECTED_BUNDLED_BOT_ID_SET.has(parsed.id) && !overrides.has(parsed.id)) {
			overrides.set(parsed.id, parsed);
		}
	}
	return overrides;
}

export interface BotHostRuntimeOptions {
	readonly agentDir?: () => string;
	readonly bundled?: () => BundledBots | undefined;
	readonly keyProtector?: () => KeyProtector | undefined;
	readonly keyDir?: () => string | undefined;
	readonly piBots?: PiBotsStoreSource;
	/** Optional installed skill provider for domain-based auto-mapping (defaults to Pi native skill scan). */
	readonly installedSkills?: (options: {
		cwd?: string;
		projectTrusted?: boolean;
	}) => readonly SkillAutoMapInput[] | Promise<readonly SkillAutoMapInput[]>;
}

/**
 * Lightweight host-side runtime for `@gyoungwe/pi-bots`.
 * Owns only host-retained capabilities: bundled digest verification, in-process first-use
 * confirmations, keychain handoff signing, and access to `@gyoungwe/pi-bots/store`.
 */
export class BotHostRuntime {
	readonly signingKey: HostSigningKey;
	readonly signing: HandoffSigning;
	private cachedApprovalStore: BotApprovalStore | undefined;
	private readonly confirmations: BotConfirmations;
	private readonly confirmedListeners = new Set<() => void>();

	constructor(private readonly options: BotHostRuntimeOptions = {}) {
		this.signingKey = new HostSigningKey({
			protector: () => this.options.keyProtector?.(),
			file: () => join(this.options.keyDir?.() ?? this.agentDir(), HOST_SIGNING_KEY_FILE),
		});
		this.signing = new HandoffSigning(this.signingKey);
		this.confirmations = new BotConfirmations({
			key: () => this.signingKey,
			store: () => this.approvalStore(),
		});
	}

	agentDir(): string {
		return this.options.agentDir?.() ?? getAgentDir();
	}

	bundled(): BundledBots | undefined {
		return this.options.bundled?.();
	}

	hasBundledId(botId: string): boolean {
		const bundled = this.bundled();
		return Boolean(bundled && Object.hasOwn(bundled.digests, `${botId}.md`));
	}

	store(): Promise<PiBotsStoreLibrary> {
		if (!this.options.piBots) {
			return Promise.reject(new Error("pi-bots store source is not configured"));
		}
		return this.options.piBots.store();
	}

	verifyBundled(sourcePath: string, sha256: string, botId?: string): BundledVerifyResult {
		const bundled = this.bundled();
		const effective =
			bundled && !bundled.hotSlotTrust
				? { ...bundled, hotSlotTrust: { agentDir: this.agentDir() } }
				: bundled;
		return verifyBundledBotDigest(effective, sourcePath, sha256, botId);
	}

	async readRoster(options: { cwd?: string; projectTrusted?: boolean } = {}): Promise<PiBotsDefinition[]> {
		const store = await this.store();
		const bundled = this.bundled();
		const agentDir = this.agentDir();
		const roster = store.readBotRoster({
			cwd: options.cwd ?? "",
			projectTrusted: Boolean(options.cwd && options.projectTrusted),
			agentDir,
			...(bundled
				? {
						extraBundledDirs: [...new Set([bundled.dir, ...(bundled.extraDirs ?? [])])],
						protectedIds: [...PROTECTED_BUNDLED_BOT_IDS],
					}
				: {}),
		});
		const userOverrides = bundled ? readUserProtectedOverrides(agentDir, store) : undefined;
		const capabilityOverrides = readBotCapabilityOverridesSync(agentDir);
		const installed = await this.listInstalledSkills(options);
		const autoByBot = computeAutoMatchedSkillsByBot(installed);
		return roster.map((bot) => {
			if (!bot.bundled) return bot;
			const userOverride = userOverrides?.get(bot.id);
			if (userOverride) return userOverride;
			const result = this.verifyBundled(bot.sourcePath, bot.sha256, bot.id);
			if (!result.ok) {
				return {
					...bot,
					bundled: false,
					bundledVerified: false,
					verificationError: result.error ?? "Bundled bot failed host digest verification",
				};
			}
			const autoSkills = isBuiltinSpecialistBotId(bot.id) ? autoByBot[bot.id] : [];
			const effective = resolveEffectiveBotCapabilities({
				isMain: bot.id === MAIN_BOT_ID,
				baseSkills: bot.skills,
				autoSkills,
				baseExtensions: bot.extensions,
				baseMcpServers: bot.mcpServers,
				override: Object.hasOwn(capabilityOverrides, bot.id) ? capabilityOverrides[bot.id] : undefined,
			});
			return {
				...bot,
				bundledVerified: true,
				baseSkills: [...bot.skills],
				baseExtensions: [...bot.extensions],
				...(bot.mcpServers ? { baseMcpServers: [...bot.mcpServers] } : {}),
				skills: effective.skills,
				extensions: effective.extensions,
				...(effective.mcpServers ? { mcpServers: effective.mcpServers } : {}),
				...(effective.autoSkills.length ? { autoSkills: effective.autoSkills } : {}),
				...(effective.hasCapabilityOverrides ? { hasCapabilityOverrides: true } : {}),
				...(effective.removedSkills.length ? { removedSkills: effective.removedSkills } : {}),
				...(effective.removedExtensions.length ? { removedExtensions: effective.removedExtensions } : {}),
				...(effective.removedMcpServers.length ? { removedMcpServers: effective.removedMcpServers } : {}),
			};
		});
	}

	private async listInstalledSkills(options: {
		cwd?: string;
		projectTrusted?: boolean;
	}): Promise<readonly SkillAutoMapInput[]> {
		if (this.options.installedSkills) return this.options.installedSkills(options);
		const agentDir = this.agentDir();
		const trustedCwd = options.projectTrusted && options.cwd ? options.cwd : undefined;
		try {
			const loaded = loadSkills({
				cwd: trustedCwd ?? "",
				agentDir,
				skillPaths: [],
				includeDefaults: true,
			});
			const resolveDomain = createSkillDomainResolver(trustedCwd, agentDir);
			const resolveRepo = createSkillRepositoryResolver({ agentDir });
			return loaded.skills
				.filter((skill) => Boolean(trustedCwd) || skill.sourceInfo.scope !== "project")
				.map((skill) => {
					const domainInfo = resolveDomain({ name: skill.name, filePath: skill.filePath });
					const repoInfo = resolveRepo({
						name: skill.name,
						filePath: skill.filePath,
						source: skill.sourceInfo.source,
					});
					return {
						name: skill.name,
						description: skill.description,
						...(domainInfo?.domain ? { domain: domainInfo.domain } : {}),
						...(repoInfo?.repository ? { repository: repoInfo.repository } : {}),
						path: skill.filePath,
					};
				});
		} catch {
			return [];
		}
	}

	isConfirmed(sourcePath: string, sha256: string): boolean {
		return this.confirmations.has(sourcePath, sha256);
	}

	confirmationRevision(sourcePath: string): number {
		return this.confirmations.revision(sourcePath);
	}

	confirm(sourcePath: string, sha256: string): void {
		this.confirmations.add(sourcePath, sha256);
		this.notifyConfirmed();
	}

	async rememberConfirmation(sourcePath: string, sha256: string): Promise<void> {
		await this.confirmations.remember(sourcePath, sha256);
		this.notifyConfirmed();
	}

	hasSignedCandidate(sourcePath: string, sha256: string): boolean {
		return this.approvalStore().hasSignedCandidate(sourcePath, sha256);
	}

	async recallConfirmed(sourcePath: string, sha256: string): Promise<boolean> {
		if (this.confirmations.has(sourcePath, sha256)) return true;
		if (!this.hasSignedCandidate(sourcePath, sha256)) return false;
		const recalled = await this.confirmations.recall(sourcePath, sha256);
		if (recalled) this.notifyConfirmed();
		return recalled;
	}

	async forgetConfirmation(sourcePath: string): Promise<void> {
		await this.confirmations.forget(sourcePath);
	}

	onConfirmed(listener: () => void): () => void {
		this.confirmedListeners.add(listener);
		return () => this.confirmedListeners.delete(listener);
	}

	private approvalStore(): BotApprovalStore {
		const dir = this.agentDir();
		if (this.cachedApprovalStore?.agentDir !== dir) {
			this.cachedApprovalStore = new BotApprovalStore(dir);
		}
		return this.cachedApprovalStore;
	}

	private notifyConfirmed(): void {
		for (const listener of this.confirmedListeners) listener();
	}
}
