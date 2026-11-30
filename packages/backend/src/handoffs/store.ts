import { rm } from "node:fs/promises";
import { join } from "node:path";
import { type HandoffRecord, HandoffRecordSchema } from "@drone/shared";
import { Check } from "typebox/value";
import { JsonStore } from "../json-store";

/** 交接存储：<agentDir>/bot-handoffs/<handoffId>.json，每次交接一个文件（不挂进整文件重写的运行索引）。 */
export const HANDOFFS_DIR = "bot-handoffs";
const HANDOFF_ID = /^[A-Za-z0-9_-]{1,80}$/;

export function isHandoffId(id: string): boolean {
	return HANDOFF_ID.test(id);
}

/**
 * 保留策略（一处）：被交付闸门引用过的交接永久保留；其余随运行索引一起淘汰。
 * 负责人的答复到了要改，只改这里。
 */
export function keepOnRunEviction(record: Pick<HandoffRecord, "gateRefs">): boolean {
	return record.gateRefs.length > 0;
}

export class HandoffStore {
	constructor(private readonly agentDir: string) {}

	private file(id: string): JsonStore<HandoffRecord | null> {
		if (!isHandoffId(id)) throw new Error(`handoff-id-invalid: ${id}`);
		return new JsonStore<HandoffRecord | null>({
			path: join(this.agentDir, HANDOFFS_DIR, `${id}.json`),
			storageId: "agent-bot-handoffs",
			defaultValue: () => null,
		});
	}

	/** 读一份；缺失、损坏或形状不对都返回 undefined（损坏由 JsonStore 记日志）。 */
	async read(id: string): Promise<HandoffRecord | undefined> {
		if (!isHandoffId(id)) return undefined;
		const value = await this.file(id).read();
		return value && Check(HandoffRecordSchema, value) ? value : undefined;
	}

	async create(record: HandoffRecord): Promise<HandoffRecord> {
		if (!Check(HandoffRecordSchema, record)) throw new Error("handoff-record-invalid");
		const written = await this.file(record.handoffId).update(() => record);
		if (!written) throw new Error("handoff-record-invalid");
		return written;
	}

	/** 读改写一份（同路径串行）；不存在时不写，返回 undefined。 */
	async update(
		id: string,
		mutate: (record: HandoffRecord) => HandoffRecord,
	): Promise<HandoffRecord | undefined> {
		if (!(await this.read(id))) return undefined;
		const written = await this.file(id).update((draft) => {
			if (!draft || !Check(HandoffRecordSchema, draft)) throw new Error("handoff-record-invalid");
			const next = { ...mutate(draft), updatedAt: Date.now() };
			if (!Check(HandoffRecordSchema, next)) throw new Error("handoff-record-invalid");
			return next;
		});
		return written ?? undefined;
	}

	/** 运行索引淘汰时调用：按保留策略删掉不需要保留的；返回删了几份。 */
	async retire(ids: readonly string[]): Promise<number> {
		let removed = 0;
		for (const id of ids) {
			const record = await this.read(id);
			if (record && keepOnRunEviction(record)) continue;
			if (!isHandoffId(id)) continue;
			await rm(join(this.agentDir, HANDOFFS_DIR, `${id}.json`), { force: true });
			removed += 1;
		}
		return removed;
	}
}
