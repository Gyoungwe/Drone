import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PiBotsDefinition, PiBotsStoreLibrary, PiBotsStoreSource } from "../extensions/pi-bots-store";
import { HandoffSigning } from "../handoffs/signature";
import { getAgentDir } from "../session-engine/engine";
import { HOST_SIGNING_KEY_FILE, HostSigningKey, type KeyProtector } from "../storage/host-signing-key";
import { BotApprovalStore, BotConfirmations } from "./approvals";
import { type BundledBots, type BundledVerifyResult, userBotsDir, verifyBundledBotDigest } from "./catalog";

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
		return verifyBundledBotDigest(this.bundled(), sourcePath, sha256, botId);
	}

	async readRoster(options: { cwd?: string; projectTrusted?: boolean } = {}): Promise<PiBotsDefinition[]> {
		const store = await this.store();
		const bundled = this.bundled();
		const roster = store.readBotRoster({
			cwd: options.cwd ?? "",
			projectTrusted: Boolean(options.cwd && options.projectTrusted),
			agentDir: this.agentDir(),
			...(bundled
				? {
						extraBundledDirs: [bundled.dir],
						protectedIds: [...PROTECTED_BUNDLED_BOT_IDS],
					}
				: {}),
		});
		const userOverrides = bundled ? readUserProtectedOverrides(this.agentDir(), store) : undefined;
		return roster.map((bot) => {
			if (!bot.bundled) return bot;
			const userOverride = userOverrides?.get(bot.id);
			if (userOverride) return userOverride;
			const result = this.verifyBundled(bot.sourcePath, bot.sha256, bot.id);
			return result.ok
				? { ...bot, bundledVerified: true }
				: {
						...bot,
						bundled: false,
						bundledVerified: false,
						verificationError: result.error ?? "Bundled bot failed host digest verification",
					};
		});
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
