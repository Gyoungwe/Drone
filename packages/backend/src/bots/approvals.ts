import { join, resolve } from "node:path";
import { JsonStore } from "../json-store";
import { createLogger } from "../log";

const log = createLogger("bot-approvals");

/**
 * 以前确认过的定义：<agentDir>/bot-approvals.json，记「文件路径 → 确认时的内容摘要」。
 * 只是提示：确认窗里据此显示「你以前确认过这份内容」。磁盘上的东西命令行都能改，所以它
 * **不免除确认，也不参与是否可派发的判定**；可派发只看本进程内存里的确认（BotConfirmations）。
 */
export const BOT_APPROVALS_FILE = "bot-approvals.json";

export interface BotApprovalRecord {
	v: 1;
	approved: Record<string, string>;
}

const empty = (): BotApprovalRecord => ({ v: 1, approved: {} });

function normalize(value: unknown): BotApprovalRecord {
	if (!value || typeof value !== "object" || Array.isArray(value)) return empty();
	const raw = (value as { approved?: unknown }).approved;
	const approved =
		raw && typeof raw === "object" && !Array.isArray(raw)
			? Object.fromEntries(
					Object.entries(raw).filter(
						(entry): entry is [string, string] =>
							typeof entry[1] === "string" && /^[0-9a-f]{64}$/.test(entry[1]),
					),
				)
			: {};
	return { v: 1, approved };
}

export class BotApprovalStore {
	private readonly store: JsonStore<BotApprovalRecord>;

	constructor(readonly agentDir: string) {
		this.store = new JsonStore<BotApprovalRecord>({
			path: join(agentDir, BOT_APPROVALS_FILE),
			storageId: "agent-bot-approvals",
			defaultValue: empty,
		});
	}

	/** 缺失或损坏都当作没有提示。 */
	read(): BotApprovalRecord {
		return normalize(this.store.readSync());
	}

	/** 记一条提示；写失败只记日志（确认本身已在内存里生效）。 */
	async remember(path: string, digest: string): Promise<void> {
		try {
			await this.store.write({
				...this.read(),
				approved: { ...this.read().approved, [resolve(path)]: digest },
			});
		} catch (error) {
			log.warn("bot confirmation hint not persisted", path, { error: String(error) });
		}
	}

	async forget(path: string): Promise<void> {
		const record = this.read();
		delete record.approved[resolve(path)];
		try {
			await this.store.write(record);
		} catch (error) {
			log.warn("bot confirmation hint not removed", path, { error: String(error) });
		}
	}
}

/** 本进程内用户确认过的（路径, 摘要）：只在宿主内存里，重启即清空。 */
export class BotConfirmations {
	private readonly confirmed = new Set<string>();

	private key(path: string, digest: string): string {
		return `${resolve(path)}\0${digest}`;
	}

	has(path: string | undefined, digest: string | undefined): boolean {
		return !!path && !!digest && this.confirmed.has(this.key(path, digest));
	}

	add(path: string, digest: string): void {
		this.confirmed.add(this.key(path, digest));
	}
}
