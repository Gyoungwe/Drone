import { join, resolve } from "node:path";
import type { PiBotsDefinition, PiBotsStoreLibrary, PiBotsStoreSource } from "../extensions/pi-bots-store";
import { HandoffSigning } from "../handoffs/signature";
import { getAgentDir } from "../session-engine/engine";
import { HOST_SIGNING_KEY_FILE, HostSigningKey, type KeyProtector } from "../storage/host-signing-key";
import { type BundledBots, type BundledVerifyResult, verifyBundledBotDigest } from "./catalog";

const PROTECTED_BUNDLED_BOT_IDS = ["main", "analysis", "knowledge", "literature", "review"];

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
	private readonly confirmed = new Map<string, string>();
	private readonly confirmedListeners = new Set<() => void>();

	constructor(private readonly options: BotHostRuntimeOptions = {}) {
		this.signingKey = new HostSigningKey({
			protector: () => this.options.keyProtector?.(),
			file: () => join(this.options.keyDir?.() ?? this.agentDir(), HOST_SIGNING_KEY_FILE),
		});
		this.signing = new HandoffSigning(this.signingKey);
	}

	agentDir(): string {
		return this.options.agentDir?.() ?? getAgentDir();
	}

	bundled(): BundledBots | undefined {
		return this.options.bundled?.();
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
		return roster.map((bot) => {
			if (!bot.bundled) return bot;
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
		return this.confirmed.get(resolve(sourcePath)) === sha256;
	}

	confirm(sourcePath: string, sha256: string): void {
		this.confirmed.set(resolve(sourcePath), sha256);
		for (const listener of this.confirmedListeners) listener();
	}

	forgetConfirmation(sourcePath: string): void {
		this.confirmed.delete(resolve(sourcePath));
	}

	onConfirmed(listener: () => void): () => void {
		this.confirmedListeners.add(listener);
		return () => this.confirmedListeners.delete(listener);
	}
}
