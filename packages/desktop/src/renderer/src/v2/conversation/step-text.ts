import { decisionFallbackReasonLabel, type useT } from "../../i18n";
import { type ContextStepMeta, domainLabel } from "./process-context-steps";
import type { ProcessStep, RunModel, RunState } from "./process-model";

export interface StreamTick {
	at: number;
	done: boolean;
	warn: boolean;
}

type T = ReturnType<typeof useT>;
type KnowledgeRecallMeta = Extract<ContextStepMeta, { type: "knowledgeRecall" }>;

function formatKnowledgeRecallTitle(meta: KnowledgeRecallMeta, t: T): string {
	const { engine, recallGate, recallRerank } = meta;
	if (!recallGate && !recallRerank) {
		return t("message.v2.contextRecall.knowledge", { count: meta.knowledgeCount });
	}
	const parts: string[] = [];
	if (engine === "laya-local") parts.push(t("message.v2.contextRecall.engineLaya"));
	else if (engine === "hosted-jev") parts.push(t("message.v2.contextRecall.engineJev"));
	if (recallGate) {
		parts.push(t("message.v2.contextRecall.gateLabel"));
		if (recallGate.fallbackReason) {
			parts.push(
				t("message.v2.contextRecall.gateFallback", {
					reason: decisionFallbackReasonLabel(recallGate.fallbackReason, t),
				}),
			);
		} else {
			const gates: string[] = [];
			const addGate = (on: boolean, key: "gateVault" | "gateSession" | "gateTemporal", conf?: number) => {
				if (!on) return;
				const pct = conf !== undefined ? ` ${Math.round(conf * 100)}%` : "";
				gates.push(`${t(`message.v2.contextRecall.${key}`)}${pct}`);
			};
			addGate(recallGate.needVault, "gateVault", recallGate.confidences?.needVault);
			addGate(recallGate.needSessionRecall, "gateSession", recallGate.confidences?.needSessionRecall);
			addGate(recallGate.needTemporal, "gateTemporal", recallGate.confidences?.needTemporal);
			parts.push(gates.length > 0 ? gates.join(" / ") : t("message.v2.contextRecall.gateNone"));
		}
	}
	if (recallRerank) {
		parts.push(
			recallRerank.fallbackReason
				? t("message.v2.contextRecall.rerankFallback", {
						reason: decisionFallbackReasonLabel(recallRerank.fallbackReason, t),
					})
				: t("message.v2.contextRecall.rerankKept", {
						kept: recallRerank.keptCount,
						total: recallRerank.totalCandidates,
					}),
		);
	}
	return parts.join(" · ");
}

/** 步骤标题：预备上下文步骤（Jev / 首轮记忆与知识库召回）按结构化元数据格式化；其余按进行态 / 完成态；出错为「{种类}调用失败」 */
export function stepTitle(step: ProcessStep, t: T, lang = "zh"): string {
	if (step.tool.toLowerCase() === "antigravity_acp_permission") {
		const isEn = lang.startsWith("en");
		if (step.status === "error") return isEn ? "Antigravity permission failed" : "Antigravity 操作授权失败";
		if (step.status === "done")
			return isEn ? "Antigravity permission confirmed" : "已完成 Antigravity 操作授权";
		return isEn ? "Waiting for Antigravity permission" : "等待 Antigravity 操作授权";
	}
	if (step.status === "error")
		return t("message.v2.step.failedTitle", { kind: t(`message.v2.kind.${step.kind}`) });
	if (step.contextMeta?.type === "jev") {
		const { route } = step.contextMeta;
		const domains = route.domains.length
			? route.domains.map((id) => domainLabel(id, lang)).join(" · ")
			: t("message.v2.jevRoute.general");
		if (route.named.length > 0) {
			return t("message.v2.jevRoute.routedWithSkills", {
				domains,
				skills: route.named.join(", "),
			});
		}
		return t("message.v2.jevRoute.routedTo", { domains });
	}
	if (step.contextMeta?.type === "memoryRecall") {
		const { durableCount, observationCount } = step.contextMeta;
		const total = durableCount + observationCount;
		if (durableCount > 0 && observationCount > 0) {
			return t("message.v2.contextRecall.memoryBoth", {
				total,
				durable: durableCount,
				observation: observationCount,
			});
		}
		if (durableCount > 0) {
			return t("message.v2.contextRecall.memoryDurable", { count: durableCount });
		}
		return t("message.v2.contextRecall.memoryObservation", { count: observationCount });
	}
	if (step.contextMeta?.type === "knowledgeRecall") {
		return formatKnowledgeRecallTitle(step.contextMeta, t);
	}
	return t(`message.v2.verb.${step.verb}.${step.status === "done" ? "done" : "pending"}`);
}

/** 右侧等宽标注：完成 = 耗时（有起止时间且 ≥ 50ms 才显示），进行中 / 等你定 / 出错 = 状态词 */
export function stepStatusText(step: ProcessStep, state: RunState, t: T): string {
	if (step.status === "error") return t("message.v2.step.error");
	if (step.status === "active")
		return state === "waiting" ? t("message.v2.step.waiting") : t("message.v2.step.active");
	// 历史回放常只有结束时间（或起止相同）：不足 50ms 的时长没有意义，不显示
	if (step.startedAt !== undefined && step.endedAt !== undefined && step.endedAt - step.startedAt >= 50) {
		const seconds = (step.endedAt - step.startedAt) / 1000;
		return seconds < 10 ? `${seconds.toFixed(1)}s` : `${Math.round(seconds)}s`;
	}
	return "";
}

/** 流光刻度：第 i 步结束落在 (i+1)/(n+1)，与进度估算同一刻度 */
export function streamTicks(run: RunModel): StreamTick[] {
	const n = run.steps.length;
	return run.steps.map((step, i) => ({
		at: (i + 1) / (n + 1),
		done: step.status === "done",
		warn: run.state === "waiting" && step.status === "active",
	}));
}

export function runHeadline(run: RunModel, t: T, lang = "zh", turnActive = false): string {
	if (run.state === "done" && turnActive)
		return t("message.v2.headline.completedSteps", { count: run.doneCount });
	if (run.headline) return run.headline;
	const active = run.steps.findLast((s) => s.status === "active");
	if (run.state === "running") return active ? stepTitle(active, t, lang) : t("message.v2.headline.running");
	if (run.state === "waiting") return t("message.v2.headline.waiting");
	return run.state === "done" ? t("message.v2.headline.done") : t(`message.v2.state.${run.state}`);
}
