import type { DecisionModelConnectionResult, DecisionModelSettings } from "@drone/shared";
import type { DecisionModelServicePort } from "../decisions/decision-point";
import { JEV_MODEL_ALIAS } from "../decisions/store";
import { createLogger } from "../log";
import type { ExtensionAPI } from "../session-engine/sdk";

const log = createLogger("harness");

/** Structured system-prompt section owned by `drone-host` for built-in Jev awareness. */
export const JEV_AWARENESS_SECTION = "drone-jev-awareness";

/** Read-only subset of DecisionModelServicePort exposed to the main-session host extension. */
export type JevHostDecisionModel = Pick<DecisionModelServicePort, "getSettings" | "testConnection">;

/** Matches standalone `jev` (case-insensitive, including next to CJK text) without matching `jenv`. */
const JEV_MENTION_RE = /(?:^|[^a-z0-9_-])jev(?:$|[^a-z0-9_-])/iu;
/** Restrict injected model/reason labels to safe single-line identifiers to prevent prompt injection. */
const SAFE_MODEL_RE = /^[a-z0-9][a-z0-9._:/-]{0,63}$/iu;
const SAFE_REASON_RE = /^[a-z0-9_-]{1,32}$/iu;

export function mentionsJev(prompt: string): boolean {
	return JEV_MENTION_RE.test(prompt);
}

function sanitizeModelLabel(value: string | undefined): string {
	const trimmed = value?.trim();
	return trimmed && SAFE_MODEL_RE.test(trimmed) ? trimmed : JEV_MODEL_ALIAS;
}

function sanitizeReasonLabel(value: string | undefined): string {
	const trimmed = value?.trim();
	return trimmed && SAFE_REASON_RE.test(trimmed) ? trimmed : "unknown";
}

function formatActivePoints(points: DecisionModelSettings["points"]): string {
	const labels: string[] = [];
	if (points.catalogClassify) labels.push("目录归类");
	if (points.turnRouting) labels.push("提问路由");
	if (points.routineScreening) labels.push("例行筛选");
	if (points.recallGate) labels.push("召回门控");
	if (points.recallRerank) labels.push("召回精排");
	if (points.memoryWriteGate) labels.push("记忆沉淀");
	return labels.length > 0 ? labels.join("、") : "无";
}

function isLocalEngine(settings: DecisionModelSettings): boolean {
	return settings.engine === "laya-local";
}

function resolveActiveModel(settings: DecisionModelSettings, probe?: DecisionModelConnectionResult): string {
	if (isLocalEngine(settings)) {
		return sanitizeModelLabel(
			probe?.ok
				? (probe.model ?? settings.localLaya?.modelId ?? undefined)
				: (settings.localLaya?.modelId ?? undefined),
		);
	}
	const selected = settings.selectedModel?.trim();
	if (selected && selected.toLowerCase() !== JEV_MODEL_ALIAS) {
		return sanitizeModelLabel(selected);
	}
	return sanitizeModelLabel(probe?.ok ? (probe.model ?? settings.resolvedModel) : settings.resolvedModel);
}

function formatProbeLine(settings: DecisionModelSettings, probe: DecisionModelConnectionResult): string {
	if (probe.ok) {
		if (isLocalEngine(settings)) {
			const model = sanitizeModelLabel(probe.model ?? settings.localLaya?.modelId ?? undefined);
			return `本轮实测连通：成功（本地 Laya ONNX 热身模型：${model}，耗时：${probe.latencyMs}ms，100% 本地推理零云端消耗）。`;
		}
		const model = sanitizeModelLabel(probe.model ?? settings.selectedModel ?? settings.resolvedModel);
		return `本轮实测连通：成功（服务端解析模型：${model}，往返耗时：${probe.latencyMs}ms，仅探测 /v1/models 零推理 token 消耗）。`;
	}
	return `本轮实测连通：失败（原因：${sanitizeReasonLabel(probe.reason)}，耗时：${probe.latencyMs}ms）。`;
}

/** Compact host context describing Drone's built-in Jev classifier (<= 6 lines, zero secret leakage). */
export function buildJevAwarenessBlock(
	settings: DecisionModelSettings,
	probe?: DecisionModelConnectionResult,
): string {
	const model = resolveActiveModel(settings, probe);
	const local = isLocalEngine(settings);
	const localReady = Boolean(settings.localLaya?.installed && settings.localLaya?.runtimeReady);
	const introLine = local
		? "在 Drone 科研工作台中，Jev 当前使用本地 Laya ONNX（离线免费）轻量科研判别引擎，所有判断 100% 在本机完成不出本机（绝不是 Java 的 jenv 版本管理器，除非用户明确提到 Java/JDK/jenv）。"
		: "在 Drone 科研工作台中，Jev 指内置的 TypeSafe System One 轻量科研判别小模型（绝不是 Java 的 jenv 版本管理器，除非用户明确提到 Java/JDK/jenv）。";
	const statusLine = local
		? `当前状态：${settings.enabled ? "已启用" : "未启用"} | 引擎：本地 Laya ONNX（离线免费） | 本地模型：${localReady ? "已就绪" : "未安装"} | 已开决策点：${formatActivePoints(settings.points)} | 模型：${model}`
		: `当前状态：${settings.enabled ? "已启用" : "未启用"} | 密钥：${settings.apiKeySet ? "已配置" : "未配置"} | 已开决策点：${formatActivePoints(settings.points)} | 模型：${model}`;
	const lines = [
		"# Drone 内置 Jev 科研判别模型（宿主说明）",
		introLine,
		"它在后台承担 6 个可独立开关的辅助决策点：① 工具与技能目录自动归类（catalogClassify）、② 疑难提问的科研意图路由（turnRouting）、③ 定时例行科研巡检价值筛选（routineScreening）、④ 知识与记忆召回门控（recallGate）、⑤ 粗召候选精排 Top-3（recallRerank）、⑥ 回合后记忆/知识库沉淀判断（memoryWriteGate）。",
		statusLine,
	];
	if (probe) lines.push(formatProbeLine(settings, probe));
	return lines.join("\n");
}

/**
 * Registers main-session `before_agent_start` awareness for Drone's built-in Jev decision model.
 * Injects a compact status summary every turn and runs a zero-token `/v1/models` probe on demand
 * when the user explicitly asks about `jev`. Never blocks or throws into the turn.
 */
export function attachJevHostAwareness(pi: ExtensionAPI, decisionModel: JevHostDecisionModel): void {
	pi.on("before_agent_start", async (event) => {
		try {
			const settings = await decisionModel.getSettings();
			let probe: DecisionModelConnectionResult | undefined;
			const canProbe = isLocalEngine(settings)
				? Boolean(settings.localLaya?.installed && settings.localLaya?.runtimeReady)
				: settings.apiKeySet;
			const shouldProbe =
				event.messageType === "user" &&
				typeof event.prompt === "string" &&
				mentionsJev(event.prompt) &&
				canProbe;
			if (shouldProbe) {
				try {
					probe = await decisionModel.testConnection();
				} catch (error) {
					log.warn("jev on-demand probe failed", { error: String(error) });
					probe = { ok: false, enabled: settings.enabled, latencyMs: 0, reason: "network" };
				}
			}
			const block = buildJevAwarenessBlock(settings, probe);
			if (event.systemPromptOptions?.sections) {
				event.systemPromptOptions.sections[JEV_AWARENESS_SECTION] = block;
				return undefined;
			}
			if (typeof event.systemPrompt === "string") {
				return { systemPrompt: `${event.systemPrompt}\n\n${block}` };
			}
			return undefined;
		} catch (error) {
			log.warn("jev host awareness skipped", { error: String(error) });
			return undefined;
		}
	});
}
