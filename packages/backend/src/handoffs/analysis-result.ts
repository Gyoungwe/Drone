import { realpath } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { HandoffRecord } from "@drone/shared";
import { within } from "./evidence";
import { isHandoffId } from "./store";
import { RESULTS_DIRNAME } from "./work-extras";

/**
 * 交付的文件是不是分析结果：解析符号链接后，落在某份交接记录登记过的结果目录之内。
 * 只认宿主登记的目录（目录名里的编号必须对得上一份记录，记录里的目录必须包含这份文件）。
 * `path` 是绝对路径（交付工具已按工作目录解析好）。返回那份分析交接，不是分析结果时返回 undefined。
 */
export async function analysisResultOf(
	path: string,
	port: { get(runId: string): Promise<HandoffRecord | null> },
): Promise<HandoffRecord | undefined> {
	const realFile = await realpath(path);
	for (let dir = dirname(realFile); dirname(dir) !== dir; dir = dirname(dir)) {
		if (basename(dirname(dir)) !== RESULTS_DIRNAME || !isHandoffId(basename(dir))) continue;
		const record = await port.get(basename(dir));
		if (record?.resultDir && within(record.resultDir, realFile) && realFile !== record.resultDir)
			return record;
	}
	return undefined;
}
