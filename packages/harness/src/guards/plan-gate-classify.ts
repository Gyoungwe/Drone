const CLUSTER_SUBMIT_RE = /^(?:slurm|hpc|pbs|sge|lsf|cluster|job)_(?:submit|run|dispatch|launch|exec)/u;

const NEGATED_ZH_RE =
	/(?<!不得|不能|不可|并非|绝非|不是|无不)(?:不|不要|禁止|严禁|切勿|无需|不得|免于)\s*(?:修改|写入|编辑|生成|创建|落盘|删除|改动|变更|覆盖|执行|运行|计算|重计算)/gu;

const NEGATED_EN_RE =
	/(?<!\b(?:not|never|hardly|cannot|can't)\s+)\b(?:without|no|never|do\s+not|don't)\s+(?:modify(?:ing)?|edit(?:ing)?|writ(?:e|ing)|creat(?:e|ing)|delet(?:e|ing)|mutat(?:e|ing)|chang(?:e|ing)|run(?:ning)?|execut(?:e|ing)|comput(?:e|ing))\b/giu;

const HEAVY_OR_WRITE_TASK_RE =
	/(?<![A-Za-z])(?:run(?:ning)?|exec(?:ut(?:e|ing|ion))?|comput(?:e|ing|ation)|fit(?:ting)?|model(?:ing|ling)?|train(?:ing)?|simul(?:at(?:e|ing|ion))|cluster(?:ing)?|integrat(?:e|ing|ion)|normaliz(?:e|ing|ation)|align(?:ing|ment)?|assembl(?:e|ing|y)|call\s+variants|quantif(?:y|ying|ication)|differential\s+expression|deseq2|edger|limma|seurat|scanpy|scvi|harmony|umap|tsne|pca|gsea|enrichment|regression|anova|cox|survival|pipeline|workflow|snakemake|nextflow|slurm|hpc|sbatch|submit(?:ting)?|benchmark(?:ing)?|preprocess(?:ing)?|filter(?:ing)?|imput(?:e|ing|ation)|infer(?:ence|ring)?|predict(?:ing|ion)?|rscript|python3?|rewrite|modify(?:ing)?|edit(?:ing)?|writ(?:e|ing)|creat(?:e|ing)|generat(?:e|ing)|sav(?:e|ing)|export(?:ing)?|plot(?:ting)?|draw(?:ing)?|render(?:ing)?|install(?:ing)?|migrat(?:e|ing)|refactor(?:ing)?|delet(?:e|ing)|remov(?:e|ing)|analy[sz](?:e|ing)\s+(?:data|cohort|samples?|counts?|expression|reads?|genes?))(?![A-Za-z])|重计算|计算|运行|执行|差异表达|差异分析|差异基因|统计拟合|统计分析|统计检验|拟合|回归|建模|模型|训练|推理|预测|聚类|整合|归一化|标准化|降维|批次校正|预处理|清洗|比对|组装|定量|富集分析|生存分析|单细胞分析|转录组分析|基因组分析|做分析|跑分析|分析一下|分析这批|分析脚本|管线|脚本|跑一遍|重跑|跑个|跑一下|提交作业|提交|写入|写回|修改|改动|编辑|更新|覆盖|重写|生成|创建|落盘|保存|输出|导出|绘图|画图|出图|渲染|安装|删除|迁移|重构/iu;

const READ_ONLY_INSPECTION_RE =
	/(?<![A-Za-z])(?:read[- ]?only|inspect(?:ion|ing)?|inventory|audit(?:ing)?|check(?:ing)?|verif(?:y|ying)|list(?:ing)?|read(?:ing)?|brows(?:e|ing)|scan(?:ning)?|summariz(?:e|ing|ation)|overview|metadata|schema|probe|status|preview|count(?:ing)?|explore\s+files?)(?![A-Za-z])|只读|盘点|核查|检查|排查|查看|读取|列举|列出|浏览|摘要|归纳|总结|探查|元数据|目录结构|状态检查|统计条目/iu;

const FORBIDDEN_EXEC_FIELDS = new Set([
	"command",
	"cmd",
	"script",
	"scripts",
	"code",
	"bash",
	"shell",
	"exec",
	"args",
	"argv",
	"playbook",
	"required_tools",
	"requiredtools",
	"outputpath",
	"outdir",
]);

const TARGET_BOT_KEYS = new Set(["bot", "botid", "agent", "targetbot", "ephemeralrole"]);
const RESUME_SESSION_KEYS = new Set(["sessionid", "runid", "dispatchid", "continue", "resumesessionfile"]);
const BATCH_ARRAY_KEYS = new Set([
	"tasks",
	"steps",
	"subtasks",
	"jobs",
	"items",
	"chain",
	"dispatches",
	"calls",
]);
const EXPLICIT_BATCH_MODES = new Set(["parallel", "chain", "batch"]);
const SKIP_TEXT_KEYS = new Set([
	"mode",
	"access",
	"readonly",
	"waitmode",
	"waitms",
	"sessionid",
	"runid",
	"dispatchid",
	"attemptid",
	"planid",
	"ticketid",
	"cwd",
	"continue",
	"resumesessionfile",
	"review_files",
]);
const TARGET_OBJECT_ID_KEYS = new Set(["id", "name"]);

const MAX_TASK_TEXT_CHARS = 32_768;
const MAX_SCAN_DEPTH = 6;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function hasCustomPrototype(rec: Record<string, unknown>): boolean {
	const proto = Object.getPrototypeOf(rec);
	return proto !== null && proto !== Object.prototype;
}

function hasNonEmptyValue(value: unknown): boolean {
	if (typeof value === "string") return value.trim().length > 0;
	if (Array.isArray(value)) return value.length > 0;
	if (isPlainRecord(value)) return Object.keys(value).length > 0 || hasCustomPrototype(value);
	return value !== undefined && value !== null && value !== false;
}

function hasForbiddenExecField(value: unknown, depth = 0): boolean {
	if (depth > MAX_SCAN_DEPTH) return true;
	if (Array.isArray(value)) return value.some((item) => hasForbiddenExecField(item, depth + 1));
	if (!isPlainRecord(value)) return false;
	if (hasCustomPrototype(value)) return true;
	for (const [key, child] of Object.entries(value)) {
		if (FORBIDDEN_EXEC_FIELDS.has(key.toLowerCase()) && hasNonEmptyValue(child)) return true;
		if (hasForbiddenExecField(child, depth + 1)) return true;
	}
	return false;
}

function collectDispatchStrings(
	value: unknown,
	out: string[],
	state: { chars: number },
	depth: number,
	inTargetObject = false,
): boolean {
	if (depth > MAX_SCAN_DEPTH || state.chars > MAX_TASK_TEXT_CHARS) return false;
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed) {
			state.chars += trimmed.length;
			if (state.chars > MAX_TASK_TEXT_CHARS) return false;
			out.push(trimmed);
		}
		return true;
	}
	if (Array.isArray(value)) {
		return value.every((item) => collectDispatchStrings(item, out, state, depth + 1, false));
	}
	if (isPlainRecord(value)) {
		if (hasCustomPrototype(value)) return false;
		for (const [key, child] of Object.entries(value)) {
			const lower = key.toLowerCase();
			if (SKIP_TEXT_KEYS.has(lower)) continue;
			if (inTargetObject && TARGET_OBJECT_ID_KEYS.has(lower)) continue;
			if (TARGET_BOT_KEYS.has(lower)) {
				if (isPlainRecord(child) && !collectDispatchStrings(child, out, state, depth + 1, true)) return false;
				continue;
			}
			if (!collectDispatchStrings(child, out, state, depth + 1, false)) return false;
		}
	}
	return true;
}

function resolveTargetBotId(rec: Record<string, unknown>): string | undefined {
	let first: string | undefined;
	for (const [key, candidate] of Object.entries(rec)) {
		if (!TARGET_BOT_KEYS.has(key.toLowerCase())) continue;
		if (typeof candidate === "string" && candidate.trim()) {
			const norm = candidate.trim().toLowerCase();
			if (norm === "analysis") return "analysis";
			first ??= norm;
		} else if (isPlainRecord(candidate)) {
			for (const [subKey, subVal] of Object.entries(candidate)) {
				if (TARGET_OBJECT_ID_KEYS.has(subKey.toLowerCase()) && typeof subVal === "string" && subVal.trim()) {
					const norm = subVal.trim().toLowerCase();
					if (norm === "analysis") return "analysis";
					first ??= norm;
				}
			}
		}
	}
	return first;
}

function resolveMode(rec: Record<string, unknown>): string | undefined {
	let matched: string | undefined;
	let count = 0;
	for (const [key, val] of Object.entries(rec)) {
		if (key.toLowerCase() !== "mode") continue;
		count += 1;
		if (count > 1 || typeof val !== "string" || !val.trim()) return undefined;
		matched = val.trim().toLowerCase();
	}
	return matched;
}

function hasResumeSessionRef(rec: Record<string, unknown>): boolean {
	for (const [key, val] of Object.entries(rec)) {
		if (RESUME_SESSION_KEYS.has(key.toLowerCase()) && hasNonEmptyValue(val)) return true;
	}
	return false;
}

function splitCamelCase(text: string): string {
	return text.replaceAll(/([a-z])([A-Z])/g, "$1 $2").replaceAll(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
}

/** Fail-closed exemption: only explicitly read-only inspection/inventory tasks with zero heavy/write verbs or exec fields skip the gate. */
function isExplicitReadOnlyAnalysisTask(rec: Record<string, unknown>): boolean {
	if (hasCustomPrototype(rec) || hasForbiddenExecField(rec)) return false;
	const parts: string[] = [];
	if (!collectDispatchStrings(rec, parts, { chars: 0 }, 0)) return false;
	const text = parts.join(" ").trim();
	if (!text) return false;
	const stripped = splitCamelCase(text.replaceAll(NEGATED_ZH_RE, " ").replaceAll(NEGATED_EN_RE, " "));
	if (HEAVY_OR_WRITE_TASK_RE.test(stripped)) return false;
	return READ_ONLY_INSPECTION_RE.test(stripped);
}

function isHeavyAnalysisDispatch(rec: Record<string, unknown>, inheritedTarget?: string, depth = 0): boolean {
	if (depth > MAX_SCAN_DEPTH || hasCustomPrototype(rec)) return true;
	const target = resolveTargetBotId(rec) ?? inheritedTarget;
	const isPotentialAnalysisResume = hasResumeSessionRef(rec);
	let hasBatchItems = false;
	for (const [key, list] of Object.entries(rec)) {
		if (!BATCH_ARRAY_KEYS.has(key.toLowerCase()) || !Array.isArray(list) || list.length === 0) continue;
		hasBatchItems = true;
		for (const item of list) {
			if (!isPlainRecord(item)) {
				if (target === "analysis" || isPotentialAnalysisResume) return true;
				continue;
			}
			if (isHeavyAnalysisDispatch(item, target, depth + 1)) return true;
		}
	}
	if (target !== "analysis" && !isPotentialAnalysisResume) return false;
	const withoutBatches = Object.fromEntries(
		Object.entries(rec).filter(([k]) => !BATCH_ARRAY_KEYS.has(k.toLowerCase())),
	);
	const mode = resolveMode(rec);
	if (hasBatchItems && mode !== undefined && EXPLICIT_BATCH_MODES.has(mode)) {
		if (hasForbiddenExecField(withoutBatches)) return true;
		const ownParts: string[] = [];
		if (!collectDispatchStrings(withoutBatches, ownParts, { chars: 0 }, 0)) return true;
		return ownParts.length > 0 && !isExplicitReadOnlyAnalysisTask(withoutBatches);
	}
	return !isExplicitReadOnlyAnalysisTask(withoutBatches);
}

/** True only for heavy compute dispatch tools (`compute_*` except read-only `compute_route`, `analysis_run`, cluster job submitters, or non-read-only `analysis` subagent). */
export function isHeavyComputeToolCall(toolName: string, input: unknown): boolean {
	const lower = toolName.trim().toLowerCase();
	if (lower === "compute_route") return false;
	if (lower.startsWith("compute_") || lower === "analysis_run") return true;
	if (CLUSTER_SUBMIT_RE.test(lower) || lower === "submit_job" || lower === "cluster_submit") return true;
	if (lower === "subagent" || lower === "bot_dispatch") {
		if (!isPlainRecord(input)) return false;
		return isHeavyAnalysisDispatch(input);
	}
	return false;
}
