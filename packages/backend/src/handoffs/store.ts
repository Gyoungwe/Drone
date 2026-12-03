import { rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { type HandoffRecord, HandoffRecordSchema } from "@drone/shared";
import { Check } from "typebox/value";
import { JsonStore } from "../json-store";
import { droneDir } from "../storage/drone-dir";
import type { HostSigningKey } from "../storage/host-signing-key";
import { HandoffSigning, unsigned } from "./signature";

/** 交接存储：<agentDir>/drone/bot-handoffs/<handoffId>.json，每次交接一个文件（不挂进整文件重写的运行索引）。 */
export const HANDOFFS_DIR = "bot-handoffs";
const HANDOFF_ID = /^[A-Za-z0-9_-]{1,80}$/;

export function isHandoffId(id: string): boolean {
	return HANDOFF_ID.test(id);
}

/**
 * 保留策略（一处）：被交付闸门引用过的交接永久保留；分析工作的交接在它的结果目录还在时保留（T666，
 * 否则结果文件会在记录被淘汰后不再受闸门管）；其余随运行索引一起淘汰。
 */
export async function keepOnRunEviction(
	record: Pick<HandoffRecord, "gateRefs" | "resultDir">,
): Promise<boolean> {
	if (record.gateRefs.length > 0) return true;
	if (!record.resultDir) return false;
	return (await stat(record.resultDir).catch(() => undefined))?.isDirectory() === true;
}

/**
 * 交接存储。每次写入（开、交回报、宿主代记、提醒、登记复核、标记被引用）都由宿主重新签名；
 * 读出时核对签名，结果放进 `signatureValid`，签名本身不交出去。磁盘上签名无效的记录，
 * 宿主之后的写入也不会替它重新签名（不把在 Drone 之外改过的记录「洗」成有效的）。
 * 有效还要求：记录里的编号与文件名一致（别的交接整份复制过来不算），且是本进程最后写下的那一版
 * （把同一份记录较早的版本换回来不算；这份锚只在内存里，重启后的重放挡不住）。
 */
export class HandoffStore {
	private readonly signing: HandoffSigning;
	/** 本进程写下的每份记录的最新签名（重放锚）。 */
	private readonly latest = new Map<string, string | undefined>();

	constructor(
		private readonly agentDir: string,
		key?: HostSigningKey,
	) {
		this.signing = new HandoffSigning(key);
	}

	/** 签名是否可用（这台电脑有可用的系统钥匙串、密钥文件解得开）。 */
	signingAvailable(): Promise<boolean> {
		return this.signing.ready();
	}

	private file(id: string): JsonStore<HandoffRecord | null> {
		if (!isHandoffId(id)) throw new Error(`handoff-id-invalid: ${id}`);
		return new JsonStore<HandoffRecord | null>({
			path: join(droneDir(this.agentDir), HANDOFFS_DIR, `${id}.json`),
			storageId: "agent-bot-handoffs",
			defaultValue: () => null,
		});
	}

	/** 读一份（附签名核对结果）；缺失、损坏或形状不对都返回 undefined（损坏由 JsonStore 记日志）。 */
	async read(id: string): Promise<HandoffRecord | undefined> {
		if (!isHandoffId(id)) return undefined;
		await this.signing.ready();
		const value = await this.file(id).read();
		return value && Check(HandoffRecordSchema, value) ? this.reveal(id, value) : undefined;
	}

	/** 签名有效、编号对得上文件名、不是本进程写过的旧版本。 */
	private trusted(id: string, record: HandoffRecord): boolean {
		const fresh = !this.latest.has(id) || this.latest.get(id) === record.signature;
		return fresh && record.handoffId === id && this.signing.verify(record);
	}

	private reveal(id: string, record: HandoffRecord): HandoffRecord {
		return { ...unsigned(record), signatureValid: this.trusted(id, record) };
	}

	async create(record: HandoffRecord): Promise<HandoffRecord> {
		await this.signing.ready();
		const sealed = this.signing.seal(record);
		if (!Check(HandoffRecordSchema, sealed)) throw new Error("handoff-record-invalid");
		const written = await this.file(record.handoffId).update(() => sealed);
		if (!written) throw new Error("handoff-record-invalid");
		this.latest.set(record.handoffId, written.signature);
		return this.reveal(record.handoffId, written);
	}

	/** 读改写一份（同路径串行）；不存在时不写，返回 undefined。 */
	async update(
		id: string,
		mutate: (record: HandoffRecord) => HandoffRecord,
	): Promise<HandoffRecord | undefined> {
		if (!(await this.read(id))) return undefined;
		const written = await this.file(id).update((draft) => {
			if (!draft || !Check(HandoffRecordSchema, draft)) throw new Error("handoff-record-invalid");
			const trusted = this.trusted(id, draft);
			const next = { ...unsigned(mutate(this.reveal(id, draft))), updatedAt: Date.now() };
			if (!Check(HandoffRecordSchema, next)) throw new Error("handoff-record-invalid");
			return trusted ? this.signing.seal(next) : next;
		});
		if (!written) return undefined;
		this.latest.set(id, written.signature);
		return this.reveal(id, written);
	}

	/** 运行索引淘汰时调用：按保留策略删掉不需要保留的；返回因结果目录还在而留下的编号（索引里也留着它们）。 */
	async retire(ids: readonly string[]): Promise<string[]> {
		const held: string[] = [];
		for (const id of ids) {
			const record = await this.read(id);
			if (record && (await keepOnRunEviction(record))) {
				if (!record.gateRefs.length) held.push(id);
				continue;
			}
			if (!isHandoffId(id)) continue;
			this.latest.delete(id);
			await rm(join(droneDir(this.agentDir), HANDOFFS_DIR, `${id}.json`), { force: true });
		}
		return held;
	}
}
