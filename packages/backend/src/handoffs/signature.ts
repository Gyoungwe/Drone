import type { HandoffRecord } from "@drone/shared";
import type { HostSigningKey } from "../storage/host-signing-key";

/** 交接记录签名的用途前缀（同一把宿主密钥以后还签别的东西，前缀把用途分开）。 */
const DOMAIN = "drone.handoff-record.v1";

/** 规范化序列化：对象键按码点排序，数组保序，undefined 的键省略；JSON 文本按 UTF-8 签。 */
export function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item ?? null)).join(",")}]`;
	if (value && typeof value === "object") {
		const entries = Object.entries(value)
			.filter(([, item]) => item !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

/** 记录去掉签名与核对结果（这两项不进签名，也不随记录交给闸门以外的读者）。 */
export function unsigned(record: HandoffRecord): HandoffRecord {
	const { signature: _signature, signatureValid: _valid, ...rest } = record;
	return rest;
}

/**
 * 交接记录的签名与核对。签的是整份记录（运行编号、派活方与接收方、任务书、文件清单与摘要、结果目录、
 * 回报的结论与作者、提交次数与历史、闸门引用……），只去掉 signature / signatureValid 两项。
 * 不可用时（没有可用的系统钥匙串）一律核对不过，写入也不带签名。
 */
export class HandoffSigning {
	constructor(private readonly key: HostSigningKey | undefined) {}

	/** 读取或生成密钥；返回签名是否可用。sign / verify 之前先 await 它。 */
	async ready(): Promise<boolean> {
		return (await this.key?.available()) ?? false;
	}

	/** 带上签名（不可用时不带）。 */
	seal(record: HandoffRecord): HandoffRecord {
		const plain = unsigned(record);
		const signature = this.key?.sign(DOMAIN, canonicalJson(plain));
		return signature ? { ...plain, signature } : plain;
	}

	/** 这份磁盘上的记录的签名是否有效（缺失、不符、不是当前密钥签的都是 false）。 */
	verify(record: HandoffRecord): boolean {
		return this.key?.verify(DOMAIN, canonicalJson(unsigned(record)), record.signature) ?? false;
	}

	/** 签发任意规范化 JSON 负载（供 `pi-bots:handoff.sign/v1` 使用）。 */
	signPayload(payload: unknown): string | undefined {
		return this.key?.sign(DOMAIN, canonicalJson(payload));
	}

	/** 核对任意规范化 JSON 负载签名（供 `pi-bots:handoff.verify/v1` 使用）。 */
	verifyPayload(payload: unknown, signature: string | undefined): boolean {
		return this.key?.verify(DOMAIN, canonicalJson(payload), signature) ?? false;
	}
}
