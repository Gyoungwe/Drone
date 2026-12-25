import { join, resolve } from "node:path";
import { JsonStore } from "../json-store";
import { createLogger } from "../log";
import { droneDir } from "../storage/drone-dir";
import type { HostSigningKey } from "../storage/host-signing-key";
import { canonicalJson } from "./signature";

const log = createLogger("bot-approvals");

/**
 * 以前确认过的定义：<agentDir>/drone/bot-approvals.json，记「文件路径 → 确认时的内容摘要」，以及钥匙串可用时
 * 宿主签名密钥对（路径, 摘要）的签名。摘要本身只是提示（确认窗里显示「你以前确认过这份内容」）；
 * 磁盘上的东西命令行都能改，所以**只有签名有效的那条才免除确认**（BotConfirmations.recall），
 * 改了摘要、改了或删了签名、密钥不可用都照问。模型改得了文件，签不了名。
 */
export const BOT_APPROVALS_FILE = "bot-approvals.json";

export interface BotApprovalRecord {
	v: 1;
	approved: Record<string, string>;
	/** 路径 → HMAC（domain = bot 确认）；没有 = 只有提示。 */
	signatures?: Record<string, string>;
}

const HEX64 = /^[0-9a-f]{64}$/;
/** 签名用途前缀（与交接记录签名分开）。 */
const DOMAIN = "drone.bot-confirmation.v1";
const signedPayload = (path: string, digest: string) => canonicalJson({ digest, path: resolve(path) });

const empty = (): BotApprovalRecord => ({ v: 1, approved: {} });

function hexEntries(raw: unknown): Record<string, string> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	return Object.fromEntries(
		Object.entries(raw).filter(
			(entry): entry is [string, string] => typeof entry[1] === "string" && HEX64.test(entry[1]),
		),
	);
}

function normalize(value: unknown): BotApprovalRecord {
	if (!value || typeof value !== "object" || Array.isArray(value)) return empty();
	const raw = value as { approved?: unknown; signatures?: unknown };
	return { v: 1, approved: hexEntries(raw.approved), signatures: hexEntries(raw.signatures) };
}

export class BotApprovalStore {
	private readonly store: JsonStore<BotApprovalRecord>;
	private writeQueue: Promise<void> = Promise.resolve();

	constructor(readonly agentDir: string) {
		this.store = new JsonStore<BotApprovalRecord>({
			path: join(droneDir(agentDir), BOT_APPROVALS_FILE),
			storageId: "agent-bot-approvals",
			defaultValue: empty,
			mode: 0o600,
		});
	}

	private enqueue(op: () => Promise<void>): Promise<void> {
		const next = this.writeQueue.then(op, op);
		this.writeQueue = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	/** 缺失或损坏都当作没有提示。 */
	read(): BotApprovalRecord {
		return normalize(this.store.readSync());
	}

	/** 磁盘上存在与 (path, digest) 匹配的已签名候选记录时返回 true；只读文件，绝不碰钥匙串。 */
	hasSignedCandidate(path: string, digest: string): boolean {
		if (!path.trim() || !digest.trim()) return false;
		const record = this.read();
		const key = resolve(path);
		return record.approved[key] === digest && Boolean(record.signatures?.[key]);
	}

	/** 记一条提示（有签名一并记，没有就去掉旧签名）；写失败只记日志（确认本身已在内存里生效）。 */
	async remember(path: string, digest: string, signature?: string): Promise<void> {
		if (!path.trim() || !digest.trim()) return;
		await this.enqueue(async () => {
			const record = this.read();
			const key = resolve(path);
			const signatures = { ...record.signatures };
			if (signature) signatures[key] = signature;
			else delete signatures[key];
			try {
				await this.store.write({ v: 1, approved: { ...record.approved, [key]: digest }, signatures });
			} catch (error) {
				log.warn("bot confirmation hint not persisted", path, { error: String(error) });
			}
		});
	}

	async forget(path: string): Promise<void> {
		if (!path.trim()) return;
		await this.enqueue(async () => {
			const record = this.read();
			const key = resolve(path);
			delete record.approved[key];
			delete record.signatures?.[key];
			try {
				await this.store.write(record);
			} catch (error) {
				log.warn("bot confirmation hint not removed", path, { error: String(error) });
			}
		});
	}
}

export interface BotConfirmationOptions {
	/** 宿主签名密钥（钥匙串保护；第一次需要时才取）。缺省 = 只在内存里记。 */
	key?: () => HostSigningKey | undefined;
	store?: () => BotApprovalStore;
}

/**
 * 用户确认过的（路径, 摘要）：本进程内存里一份（重启即清空）；钥匙串可用时另把签名落盘，
 * 下次启动 recall 核对签名有效、摘要一致才记回内存。钥匙串不可用时退回只在本进程内有效。
 */
export class BotConfirmations {
	private readonly confirmed = new Map<string, string>();
	private readonly revisions = new Map<string, number>();

	constructor(private readonly options: BotConfirmationOptions = {}) {}

	private bumpRevision(file: string): void {
		this.revisions.set(file, (this.revisions.get(file) ?? 0) + 1);
	}

	/** 单调版本号：用于检测在途确认弹窗期间该路径是否被 save/approve/forget 变更。 */
	revision(path: string | undefined): number {
		return path?.trim() ? (this.revisions.get(resolve(path)) ?? 0) : 0;
	}

	has(path: string | undefined, digest: string | undefined): boolean {
		return !!path?.trim() && !!digest?.trim() && this.confirmed.get(resolve(path)) === digest;
	}

	add(path: string, digest: string): void {
		if (!path.trim() || !digest.trim()) return;
		const file = resolve(path);
		this.confirmed.set(file, digest);
		this.bumpRevision(file);
	}

	async forget(path: string): Promise<void> {
		if (!path.trim()) return;
		const file = resolve(path);
		this.confirmed.delete(file);
		this.bumpRevision(file);
		const store = this.options.store?.();
		if (store) await store.forget(path);
	}

	/** 用户刚确认：记入内存，签名（可用时）后落盘。 */
	async remember(path: string, digest: string): Promise<void> {
		if (!path.trim() || !digest.trim()) return;
		this.add(path, digest);
		const store = this.options.store?.();
		if (!store) return;
		const key = this.options.key?.();
		let signature: string | undefined;
		if (key) {
			try {
				if (await key.available()) signature = key.sign(DOMAIN, signedPayload(path, digest));
			} catch (error) {
				log.warn("bot confirmation signing failed; keeping in-memory approval only", path, {
					error: String(error),
				});
			}
		}
		await store.remember(path, digest, signature);
	}

	/** 以前的启动里确认过、落盘记录摘要一致且签名有效：记回内存并返回 true；否则 false（照问）。 */
	async recall(path: string, digest: string): Promise<boolean> {
		if (!path.trim() || !digest.trim()) return false;
		if (this.has(path, digest)) return true;
		const store = this.options.store?.();
		const key = this.options.key?.();
		if (!store || !key) return false;
		const record = store.read();
		const file = resolve(path);
		if (record.approved[file] !== digest || !record.signatures?.[file]) return false;
		try {
			if (!(await key.available())) return false;
			if (!key.verify(DOMAIN, signedPayload(file, digest), record.signatures[file])) return false;
		} catch (error) {
			log.warn("bot confirmation verification failed; requiring re-confirmation", path, {
				error: String(error),
			});
			return false;
		}
		this.add(path, digest);
		return true;
	}
}
