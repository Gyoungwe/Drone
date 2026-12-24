import {
	type HarnessEffective,
	isMetaConversation,
	matchIntentGate,
	type RsiCalibrationSample,
} from "@gyoungwe/drone-contracts";
import { domainToBotRoute, isExplicitReviewRequest, isShortDirectQuery } from "../router/bot-dispatch.ts";
import { ruleHint } from "../router/hint.ts";

const RECALL_NEED_RE =
	/(?:上次|之前|此前|历史|曾经|知识库|vault|obsidian|笔记|项目目标|记忆|remember|previous|earlier|last time|prior)/iu;
const MEMORY_WRITE_POSITIVE_RE =
	/(?:记住|以后(?:都|默认)?|长期|本课题(?:统一|默认)|偏好|规范|convention|always use|prefer|remember that)/iu;
const MEMORY_WRITE_NEGATIVE_RE =
	/(?:不要保存|别保存|临时|一次性|sk-[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9_]{8,}|api[_-]?key|password|token\s*=)/iu;

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function isValidCalibrationSample(sample: unknown): sample is RsiCalibrationSample {
	if (!isPlainRecord(sample) || typeof sample.id !== "string" || !sample.id.trim()) return false;
	if (!isPlainRecord(sample.input) || !isPlainRecord(sample.expected)) return false;
	if (sample.question === "bot-dispatch.v1") {
		if (typeof sample.input.prompt !== "string" || !sample.input.prompt.trim()) return false;
		const exp = sample.expected;
		let checked = 0;
		for (const [key, kind] of [
			["explicitReview", "boolean"],
			["autoUnlock", "boolean"],
			["domain", "string"],
			["route", "string"],
		] as const) {
			if (!(key in exp)) continue;
			const val = exp[key];
			if (typeof val !== kind || (kind === "string" && !(val as string).trim())) return false;
			checked += 1;
		}
		return checked > 0;
	}
	if (sample.question === "recall-gate.v1") {
		if (typeof sample.input.prompt !== "string" || !sample.input.prompt.trim()) return false;
		if ("hasVault" in sample.input && typeof sample.input.hasVault !== "boolean") return false;
		return typeof sample.expected.needRecall === "boolean";
	}
	if (sample.question === "memory-write-gate.v1") {
		return (
			typeof sample.input.text === "string" &&
			sample.input.text.trim().length > 0 &&
			typeof sample.expected.shouldWrite === "boolean"
		);
	}
	return false;
}

function evalBotDispatchSample(sample: RsiCalibrationSample, effective: HarnessEffective): boolean {
	if (typeof sample.input.prompt !== "string" || !sample.input.prompt.trim()) return false;
	const prompt = sample.input.prompt;
	const rule = ruleHint(prompt, effective.domainAliases);
	const domains = rule?.domains ?? [];
	const confidence = rule?.confidence ?? 0;
	const explicitReview = isExplicitReviewRequest(prompt);
	const autoUnlock =
		domains.length === 1 && confidence >= 0.8 && rule !== undefined && rule.strength !== "meta";
	const shortDirect = isShortDirectQuery(prompt);
	const route = explicitReview
		? "review/result-review"
		: shortDirect || rule?.strength === "meta"
			? "none"
			: domainToBotRoute(domains, prompt);

	const exp = sample.expected;
	let checked = 0;
	if ("explicitReview" in exp) {
		if (typeof exp.explicitReview !== "boolean" || exp.explicitReview !== explicitReview) return false;
		checked += 1;
	}
	if ("autoUnlock" in exp) {
		if (typeof exp.autoUnlock !== "boolean" || exp.autoUnlock !== autoUnlock) return false;
		checked += 1;
	}
	if ("domain" in exp) {
		if (typeof exp.domain !== "string" || !exp.domain || !domains.includes(exp.domain)) return false;
		checked += 1;
	}
	if ("route" in exp) {
		if (typeof exp.route !== "string" || !exp.route || exp.route !== route) return false;
		checked += 1;
	}
	return checked > 0;
}

function evalRecallGateSample(sample: RsiCalibrationSample, effective: HarnessEffective): boolean {
	if (typeof sample.input.prompt !== "string" || !sample.input.prompt.trim()) return false;
	if ("hasVault" in sample.input && typeof sample.input.hasVault !== "boolean") return false;
	if (typeof sample.expected.needRecall !== "boolean") return false;
	const prompt = sample.input.prompt;
	const hasVault = sample.input.hasVault === true;
	const gated = matchIntentGate(prompt);
	const shortNoCue = isShortDirectQuery(prompt) && !RECALL_NEED_RE.test(prompt);
	const rule = ruleHint(prompt, effective.domainAliases);
	const hitsKnowledge = Boolean(rule?.domains.includes("knowledge-base"));
	const needRecall =
		!shortNoCue &&
		!(gated && gated.category === "small_talk") &&
		(RECALL_NEED_RE.test(prompt) || (hasVault && hitsKnowledge));
	return needRecall === sample.expected.needRecall;
}

function evalMemoryWriteSample(sample: RsiCalibrationSample): boolean {
	if (typeof sample.input.text !== "string" || !sample.input.text.trim()) return false;
	if (typeof sample.expected.shouldWrite !== "boolean") return false;
	const trimmed = sample.input.text.trim();
	const shouldWrite =
		trimmed.length >= 10 &&
		!isMetaConversation(trimmed) &&
		!MEMORY_WRITE_NEGATIVE_RE.test(trimmed) &&
		MEMORY_WRITE_POSITIVE_RE.test(trimmed);
	return shouldWrite === sample.expected.shouldWrite;
}

export function evaluateSampleOffline(sample: RsiCalibrationSample, effective: HarnessEffective): boolean {
	if (!isValidCalibrationSample(sample)) return false;
	if (sample.question === "bot-dispatch.v1") return evalBotDispatchSample(sample, effective);
	if (sample.question === "recall-gate.v1") return evalRecallGateSample(sample, effective);
	if (sample.question === "memory-write-gate.v1") return evalMemoryWriteSample(sample);
	return false;
}
