import { realpath } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { HandoffRecord } from "@drone/shared";
import { isHandoffId } from "./store";
import { RESULTS_DIRNAME } from "./work-extras";

/** 宿主建的结果目录名是交接编号（宿主生成的 UUID）。 */
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 一份分析结果：登记它的分析交接（签名有效、登记的目录正是这个目录），或者闸门要拒绝的原因。 */
export type AnalysisResult =
	| { record: HandoffRecord }
	| { refused: "analysis-unverifiable" | "analysis-unrecorded" };

/**
 * 交付的文件是不是分析结果：解析符号链接后，落在某个 `analysis-results/<编号>` 形状的目录里。
 * 失败即拒绝（T666）：形状对得上，但找不到签名有效、且登记的正是这个目录的分析交接（记录被删、
 * 整个记录目录被删、记录被改坏或换成别的交接、模型自己建的同形状目录、目录被挪到别处），
 * 一律返回拒绝原因，而不是当普通文件放行。名字不是 UUID 且没有对应记录的目录（例如用户自己的
 * `analysis-results/2024`）不算。`path` 是绝对路径（交付工具已按工作目录解析好）。
 */
export async function analysisResultOf(
	path: string,
	port: { get(runId: string): Promise<HandoffRecord | null> },
): Promise<AnalysisResult | undefined> {
	const realFile = await realpath(path);
	for (let dir = dirname(realFile); dirname(dir) !== dir; dir = dirname(dir)) {
		const id = basename(dir);
		if (basename(dirname(dir)) !== RESULTS_DIRNAME || !isHandoffId(id)) continue;
		const record = await port.get(id);
		if (!record && !RUN_ID.test(id)) continue;
		if (!record) return { refused: "analysis-unrecorded" };
		// 签名无效的记录里的 resultDir 不可信，不看它记的目录。
		if (record.signatureValid !== true) return { refused: "analysis-unverifiable" };
		return record.resultDir === dir ? { record } : { refused: "analysis-unrecorded" };
	}
	return undefined;
}
