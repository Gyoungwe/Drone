import type { MemoryProposalType } from "@gyoungwe/drone-contracts/nsh-protocol";
import type { PiCoreLocation, PiCoreSource } from "../extensions/pi-core-library";
import { resolveGlobalMemoryDir } from "./memory-global-dir";
import type { AskUserAutoApplyDeps, AskUserRouteEntryLike, MemorySyncBus } from "./memory-sync-bus";

const LATIN_STOPWORDS = new Set(
	(
		"the and for with from that this these those not are was were been being have has had will can may " +
		"use using used all any always never default only must should prefer instead avoid change switch replace " +
		"into without about after before between each every other same such some more most very also just still " +
		"already than then when what where which our your its project projects user users data file files note notes " +
		"code script scripts format style mode rule rules type name path line list text table result results report " +
		"analysis research output outputs input inputs value values item items page pages info true false null none " +
		"auto main base keep make need want like save read write check test tests build run work time date dont cant " +
		"wont cannot per via but out off too now how why who yes yet end top new old one two set get add try log doc " +
		"dir tmp app min max avg sum num str int err msg ref src dst non pre sub is to in of on at by as be or an if " +
		"it no so up do we my he me us ok"
	).split(" "),
);
const CJK_STOP_PHRASE_RE =
	/(?:本项目|本课题|当前项目|所有|默认|必须|严禁|不要|别用|不用|不再|以后|总是|统一|固定|使用|采用|进行|可以|需要|我们|用户|项目|课题|改为|改用|改成|换成|换为|取消|放弃|替代|偏好|保持|确保|尽量|优先|直接|不能|禁止|避免|保存|记录|文件|数据|结果|内容|这个|一个|如果|或者|以及|通过|用于)/gu;
const OVERRIDE_CUE_RE =
	/(?:改为|改用|改成|换成|换为|不用|不要|别用|不再|取消|放弃|替代|放宽|调整|修改|严禁|禁止|\b(?:instead|replace|switch|change|drop|stop|avoid|never|not|don't|dont|cannot|no\s+longer|rather\s+than)\b)/iu;
const LATIN_TOKEN_RE = /[a-z0-9][a-z0-9._-]{1,}/gu;
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2,}/gu;

function extractOverlapSignals(raw: string) {
	const normalized = raw.normalize("NFKC").toLowerCase().replaceAll(/\s+/gu, " ").trim();
	const latin = new Set<string>();
	for (const match of normalized.matchAll(LATIN_TOKEN_RE)) {
		const token = match[0];
		if (!LATIN_STOPWORDS.has(token)) latin.add(token);
		for (const part of token.split(/[._-]+/u)) {
			if (part.length >= 2 && !LATIN_STOPWORDS.has(part)) latin.add(part);
		}
	}
	const cjkBigrams = new Set<string>();
	for (const match of normalized.replaceAll(CJK_STOP_PHRASE_RE, " ").matchAll(CJK_RUN_RE)) {
		const run = match[0];
		for (let i = 0; i < run.length - 1; i += 1) cjkBigrams.add(run.slice(i, i + 2));
	}
	return { normalized, latin, cjkBigrams, hasOverrideCue: OVERRIDE_CUE_RE.test(normalized) };
}

/**
 * Delegates to `pi-core`'s `overlapsLockedRuleText` when provided; otherwise uses a lossless
 * NFKC + phrase-level CJK bigram matcher (never stripping single semantic CJK characters).
 */
export function overlapsLockedText(
	candidate: string,
	existing: string,
	matcher?: (candidateText: string, ruleText: string) => boolean,
): boolean {
	if (matcher) return matcher(candidate, existing);
	const a = extractOverlapSignals(candidate);
	const b = extractOverlapSignals(existing);
	if (!a.normalized || !b.normalized) return false;
	if (a.normalized === b.normalized) return true;
	if (
		a.normalized.length >= 8 &&
		b.normalized.length >= 8 &&
		(a.normalized.includes(b.normalized) || b.normalized.includes(a.normalized))
	) {
		return true;
	}
	let [latinHits, alphaLatinHits, hasDistinctiveLatin] = [0, 0, false];
	for (const token of a.latin) {
		if (!b.latin.has(token)) continue;
		latinHits += 1;
		if (/[a-z]/u.test(token)) {
			alphaLatinHits += 1;
			if (token.length >= 3) hasDistinctiveLatin = true;
		}
	}
	let cjkHits = 0;
	for (const bigram of a.cjkBigrams) if (b.cjkBigrams.has(bigram)) cjkHits += 1;
	if (hasDistinctiveLatin || latinHits >= 2 || cjkHits >= 2 || (latinHits >= 1 && cjkHits >= 1)) return true;
	return (a.hasOverrideCue || b.hasOverrideCue) && (alphaLatinHits >= 1 || cjkHits >= 1);
}

function resolveLocation(agentDir: string, layer: "global" | "project", projectCwd?: string): PiCoreLocation {
	if (layer === "project" && projectCwd) return { layer: "project", projectPath: projectCwd };
	return { layer: "global", globalDir: resolveGlobalMemoryDir({ agentDir }) };
}

/** Builds runtime `AskUserAutoApplyDeps` bridging `ask_user` answers to `pi-core` + `MemorySyncBus`. */
export function createAskUserAutoApplyDeps(options: {
	readonly agentDir: string;
	readonly piCore: PiCoreSource;
	readonly syncBus?: MemorySyncBus;
}): AskUserAutoApplyDeps {
	return {
		agentDir: options.agentDir,
		syncBus: options.syncBus,
		findConflictingLocked: async (entry) => {
			const candidate = `${entry.suggestedTitle} ${entry.suggestedContent}`;
			const lib = await options.piCore.lib().catch(() => undefined);
			if (!lib) {
				const err = new Error("Memory library (@gyoungwe/pi-core) is not available") as Error & {
					code?: string;
				};
				err.code = "SERVICE_UNAVAILABLE";
				throw err;
			}
			const overlap = (a: string, b: string) => overlapsLockedText(a, b, lib.overlapsLockedRuleText);
			if (lib.readCoreProfile) {
				const coreLayers: Array<readonly ["global" | "project", string | undefined]> =
					entry.suggestedLayer === "project" && entry.sourceProjectCwd
						? [
								["project", entry.sourceProjectCwd],
								["global", undefined],
							]
						: [["global", undefined]];
				for (const [layer, cwd] of coreLayers) {
					for (const item of lib.readCoreProfile(resolveLocation(options.agentDir, layer, cwd)).items) {
						if (item.locked && overlap(candidate, item.text)) {
							return {
								layer: "core_profile" as const,
								...(layer === "project" && cwd ? { projectCwd: cwd } : {}),
								id: item.id,
								file: "core-profile.md",
								category: item.category,
								text: item.text,
							};
						}
					}
				}
			}
			if (lib.listMemories) {
				const location = resolveLocation(options.agentDir, entry.suggestedLayer, entry.sourceProjectCwd);
				for (const item of lib.listMemories(location).entries) {
					if (
						item.locked === true &&
						(overlap(entry.suggestedTitle, item.name) || overlap(candidate, item.body))
					) {
						return {
							layer: entry.suggestedLayer,
							...(entry.suggestedLayer === "project" && entry.sourceProjectCwd
								? { projectCwd: entry.sourceProjectCwd }
								: {}),
							file: item.file,
							text: item.body,
						};
					}
				}
			}
			return null;
		},
		applyEntry: async (entry: AskUserRouteEntryLike & { readonly host?: string }) => {
			const lib = await options.piCore.lib();
			const location = resolveLocation(options.agentDir, entry.suggestedLayer, entry.sourceProjectCwd);
			const validType: MemoryProposalType =
				entry.suggestedType === "user" ||
				entry.suggestedType === "feedback" ||
				entry.suggestedType === "reference"
					? entry.suggestedType
					: "project";
			const change = lib.saveMemoryAsUser(location, {
				type: validType,
				name: entry.suggestedTitle,
				body: entry.suggestedContent,
				...(entry.host ? { host: entry.host } : {}),
			});
			return { file: change.file, revisionId: change.revisionId };
		},
	};
}
