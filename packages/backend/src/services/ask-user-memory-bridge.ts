import { join } from "node:path";
import type { MemoryProposalType } from "@gyoungwe/drone-contracts/nsh-protocol";
import type { PiCoreLocation, PiCoreSource } from "../extensions/pi-core-library";
import { readCoreProfileFallback } from "./memory-fallback-fs";
import { resolveGlobalMemoryDir } from "./memory-global-dir";
import type { AskUserAutoApplyDeps, AskUserRouteEntryLike, MemorySyncBus } from "./memory-sync-bus";

const normText = (value: string): string =>
	value
		.toLowerCase()
		.replaceAll(/[\s\p{P}]+/gu, " ")
		.trim();

const EN_STOPWORDS = new Set([
	"the",
	"and",
	"for",
	"with",
	"use",
	"using",
	"all",
	"not",
	"dont",
	"don",
	"from",
	"that",
	"this",
	"are",
	"was",
	"were",
	"will",
	"should",
	"default",
	"please",
	"always",
	"never",
	"prefer",
	"only",
	"into",
	"when",
	"instead",
	"replace",
	"switch",
	"avoid",
	"forbid",
	"ban",
]);
const CJK_STOPCHARS = new Set([
	..."的了在是和与或为把被将对于中上下这那也都就而及以可会要有无个一所做用使严禁不要不用不得改换替默全每请总".split(
		"",
	),
]);
const NEGATION_OR_SWITCH_RE =
	/(?:严禁|禁止|不要|不用|不得|避免|取消|放弃|改用|改为|换成|替换|替代|切换|instead|replace|switch|avoid|never|forbid|ban|stop\s+using|don'?t\s+use|do\s+not\s+use)/iu;
const DOMAIN_TOPIC_RE =
	/(?:图表|配色|色板|颜色|彩虹|字体|语言|模型|阈值|格式|单位|引用|代码|风格|导出|主题|缩进|chart|plot|palette|color|font|language|model|threshold|format|citation|style|export)/giu;

function extractMeaningfulTokens(raw: string): Set<string> {
	const lower = raw.toLowerCase();
	const tokens = new Set<string>();
	for (const match of lower.matchAll(/[a-z0-9][a-z0-9_-]{1,}/gu)) {
		const word = match[0];
		if (!EN_STOPWORDS.has(word)) tokens.add(word);
		for (const part of word.split(/[-_]+/)) {
			if (part.length >= 2 && !EN_STOPWORDS.has(part)) tokens.add(part);
		}
	}
	for (const match of lower.matchAll(/\p{Script=Han}+/gu)) {
		const filtered = [...match[0]].filter((ch) => !CJK_STOPCHARS.has(ch));
		for (let i = 0; i + 1 < filtered.length; i += 1) {
			tokens.add(`${filtered[i]}${filtered[i + 1]}`);
		}
	}
	return tokens;
}

function extractTopics(raw: string): Set<string> {
	const topics = new Set<string>();
	for (const match of raw.toLowerCase().matchAll(DOMAIN_TOPIC_RE)) {
		topics.add(match[0]);
	}
	return topics;
}

/** Detects direct inclusion, keyword/CJK-bigram overlap, or polarity-reversal on a shared topic. */
export function overlapsLockedText(candidate: string, existing: string): boolean {
	const a = normText(candidate);
	const b = normText(existing);
	if (!a || !b) return false;
	if (a === b) return true;
	if (a.length >= 8 && b.length >= 8 && (a.includes(b) || b.includes(a))) return true;
	const tokensA = extractMeaningfulTokens(candidate);
	const tokensB = extractMeaningfulTokens(existing);
	if (tokensA.size === 0 || tokensB.size === 0) return false;
	let sharedCount = 0;
	for (const tok of tokensA) {
		if (tokensB.has(tok)) sharedCount += 1;
	}
	const minSize = Math.min(tokensA.size, tokensB.size);
	if (sharedCount >= 3 || (sharedCount >= 2 && sharedCount / minSize >= 0.25)) return true;
	if (NEGATION_OR_SWITCH_RE.test(candidate) || NEGATION_OR_SWITCH_RE.test(existing)) {
		if (sharedCount >= 2) return true;
		const topicsA = extractTopics(candidate);
		const topicsB = extractTopics(existing);
		for (const topic of topicsA) {
			if (topicsB.has(topic)) return true;
		}
	}
	return false;
}

function resolveLocation(
	agentDir: string,
	layer: "global" | "project",
	projectCwd?: string,
): { readonly location: PiCoreLocation; readonly dir: string } {
	if (layer === "project" && projectCwd) {
		return {
			location: { layer: "project", projectPath: projectCwd },
			dir: join(projectCwd, ".pi", "pi-core", "memory"),
		};
	}
	const globalDir = resolveGlobalMemoryDir({ agentDir });
	return { location: { layer: "global", globalDir }, dir: globalDir };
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
			const readCore = (layer: "global" | "project", cwd?: string) => {
				const { location, dir } = resolveLocation(options.agentDir, layer, cwd);
				const readFn = (
					lib as
						| {
								readCoreProfile?: (loc: PiCoreLocation) => {
									items: readonly { id: string; locked: boolean; text: string }[];
								};
						  }
						| undefined
				)?.readCoreProfile;
				return readFn ? readFn(location).items : readCoreProfileFallback(dir, layer, cwd);
			};
			const coreLayers: Array<readonly ["global" | "project", string | undefined]> =
				entry.suggestedLayer === "project" && entry.sourceProjectCwd
					? [
							["project", entry.sourceProjectCwd],
							["global", undefined],
						]
					: [["global", undefined]];
			for (const [layer, cwd] of coreLayers) {
				for (const item of readCore(layer, cwd)) {
					if (item.locked && overlapsLockedText(candidate, item.text)) {
						return { id: item.id, text: item.text };
					}
				}
			}
			if (lib?.listMemories) {
				const { location } = resolveLocation(options.agentDir, entry.suggestedLayer, entry.sourceProjectCwd);
				for (const item of lib.listMemories(location).entries) {
					const locked = (item as { locked?: boolean }).locked === true;
					if (
						locked &&
						(overlapsLockedText(entry.suggestedTitle, item.name) || overlapsLockedText(candidate, item.body))
					) {
						return { file: item.file, text: item.body };
					}
				}
			}
			return null;
		},
		applyEntry: async (entry: AskUserRouteEntryLike & { readonly host?: string }) => {
			const lib = await options.piCore.lib();
			const { location } = resolveLocation(options.agentDir, entry.suggestedLayer, entry.sourceProjectCwd);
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
