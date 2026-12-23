import { DOMAIN_IDS, matchIntentGate, OTHER_DOMAIN } from "@gyoungwe/drone-contracts";

const ROUTE_HINT = "drone-route-hint";
const EXPANDED_ENTRY = "drone-capability-expanded";
const REAL_ROUTE_SOURCES = new Set(["rule", "jev", "named"]);

/** Hard cap on consecutive sticky carry hops without a fresh real route or explicit expansion. */
export const MAX_CARRY_HOPS = 1;

interface BranchEntry {
	type?: string;
	customType?: string;
	data?: unknown;
	details?: unknown;
	message?: { role?: string };
}

export interface PreparedRoutePrompt {
	text: string;
	explicitCapabilityRequest: boolean;
	continuation: boolean;
	domains: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function validDomains(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter(
		(domain): domain is string =>
			typeof domain === "string" && domain !== OTHER_DOMAIN.id && DOMAIN_IDS.has(domain),
	);
}

function hintRecord(entry: BranchEntry): Record<string, unknown> | undefined {
	return isRecord(entry.details) ? entry.details : isRecord(entry.data) ? entry.data : undefined;
}

function isUserTurn(entry: BranchEntry): boolean {
	return entry.type === "message" && entry.message?.role === "user";
}

function latestTurnBlocksCarry(latestSlice: readonly BranchEntry[]): boolean {
	let hasRealSignal = false;
	let sawCarryHint = false;
	for (const entry of latestSlice) {
		if (entry.type === "custom" && entry.customType === EXPANDED_ENTRY && isRecord(entry.data)) {
			if (entry.data.action === "reset") return true;
			if (entry.data.action !== "unload" && validDomains(entry.data.domains).length > 0) hasRealSignal = true;
		} else if (entry.customType === ROUTE_HINT) {
			const record = hintRecord(entry);
			const source = typeof record?.source === "string" ? record.source : undefined;
			const domains = record ? validDomains(record.domains) : [];
			if (source === "meta" || domains.length === 0) return true;
			if (source === "carry") sawCarryHint = true;
			else if (!source || REAL_ROUTE_SOURCES.has(source)) hasRealSignal = true;
		}
	}
	if (sawCarryHint && !hasRealSignal) return true;
	return !hasRealSignal;
}

/**
 * Replays only non-carry route and expansion records within a bounded window (`MAX_CARRY_HOPS = 1`).
 * Any `source === "meta"`, empty-domain no-route turn, or already-carried turn resets carry to `[]`.
 */
export function carryDomains(branch: readonly unknown[]): string[] {
	const entries = branch.filter(isRecord) as BranchEntry[];
	const recentUserTurns: number[] = [];
	for (let index = entries.length - 1; index >= 0 && recentUserTurns.length < 2; index -= 1) {
		if (isUserTurn(entries[index] as BranchEntry)) recentUserTurns.push(index);
	}
	if (recentUserTurns.length > 0) {
		const latestSlice = entries.slice(recentUserTurns[0] ?? 0);
		if (latestTurnBlocksCarry(latestSlice)) return [];
	}
	const start = recentUserTurns.at(-1) ?? 0;
	const recent = entries.slice(start);
	const expanded = new Map<string, number>();
	const routed: { domain: string; index: number }[] = [];
	for (const [index, raw] of recent.entries()) {
		const entry = raw as BranchEntry;
		if (entry.type === "custom" && entry.customType === EXPANDED_ENTRY && isRecord(entry.data)) {
			const domains = validDomains(entry.data.domains);
			if (entry.data.action === "reset") expanded.clear();
			else if (entry.data.action === "unload") {
				for (const domain of domains) expanded.delete(domain);
			} else {
				for (const domain of domains) expanded.set(domain, index);
			}
		} else if (entry.customType === ROUTE_HINT) {
			const record = hintRecord(entry);
			const source = typeof record?.source === "string" ? record.source : undefined;
			if (source === "carry") continue;
			const domains = record ? validDomains(record.domains) : [];
			routed.length = 0;
			expanded.clear();
			if (source === "meta" || domains.length === 0) continue;
			for (const domain of domains) routed.push({ domain, index });
		}
	}
	return [...routed, ...[...expanded].map(([domain, index]) => ({ domain, index }))]
		.sort((left, right) => right.index - left.index)
		.filter((item, index, all) => all.findIndex((candidate) => candidate.domain === item.domain) === index)
		.slice(0, 2)
		.map((item) => item.domain);
}

/** Removes capability-loading meta instructions before any rule or Jev classification. */
export function stripCapabilityInstructions(text: string): {
	text: string;
	explicitCapabilityRequest: boolean;
} {
	const instruction =
		/(?:(?:请|麻烦|记得|别忘了)\s{0,4})?(?:加载|载入|启用|调用|用上)\s{0,4}(?:(?:一?下|相关|对应|所需)(?:的)?\s{0,4}){0,6}能力(?:包)?/giu;
	const explicitCapabilityRequest = instruction.test(text);
	instruction.lastIndex = 0;
	if (!explicitCapabilityRequest) return { text, explicitCapabilityRequest: false };
	const stripped = text
		.replaceAll(instruction, " ")
		.replaceAll(/^[\s，,。.!！?？:：;；]+|[\s，,。.!！?？:：;；]+$/gu, "")
		.replaceAll(/[\t ]+/gu, " ")
		.trim();
	return { text: stripped, explicitCapabilityRequest };
}

export function isContinuationPhrase(text: string): boolean {
	const compact = text.replaceAll(/[\s，,。.!！?？:：;；、]+/gu, "");
	return /^(?:好(?:吧|的)?|行|可以|收到|ok|okay|continue|proceed|goahead|(?:那|请|麻烦)?(?:你来|我们来)?(?:继续|接着)(?:吧|呢|完成|做|推进|闭环|补充|完善|一下|下一步)?|(?:都|全部|这些)?补上(?:吧|一下|完成)?|按(?:这个|上述|上面|前面|刚才的?)(?:方案)?(?:来)?(?:做|办|补|完成|执行)?|照(?:这个|上述|上面|前面)(?:做|办|补|完成)?|继续完成)$/iu.test(
		compact,
	);
}

/** Turns short acknowledgements into branch-local carry and exposes the L0 load-capability signal. */
export function prepareRoutePrompt(text: string, branch: readonly unknown[]): PreparedRoutePrompt {
	const cleaned = stripCapabilityInstructions(text);
	const continuation =
		isContinuationPhrase(cleaned.text) || (cleaned.explicitCapabilityRequest && !cleaned.text);
	return {
		...cleaned,
		continuation,
		domains: carryDomains(branch),
	};
}

/** Small talk and meta/no-route queries are excluded from sticky inheritance. */
export function isClearlyUnrelatedText(text: string): boolean {
	return matchIntentGate(text) !== undefined;
}
