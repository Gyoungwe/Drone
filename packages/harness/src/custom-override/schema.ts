import { createHash } from "node:crypto";
import {
	DEFAULT_EVAP_CONFIG,
	DOMAIN_IDS,
	type HarnessConfigSnapshot,
	type HarnessEffective,
	type HarnessOverridePayload,
} from "@gyoungwe/drone-contracts";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { scanMcpToolDefinitions } from "../guards/skill-mcp-scanner.ts";

export const MAX_PROMPT_FRAGMENTS = 20;
export const MAX_FRAGMENT_TITLE = 80;
export const MAX_FRAGMENT_CONTENT = 4000;
export const MAX_ALIASES_PER_DOMAIN = 30;
export const MAX_ALIAS_LENGTH = 60;
export const MAX_CUSTOM_NOTE_LENGTH = 500;

export const BUILTIN_HARNESS_EFFECTIVE: HarnessEffective = {
	promptFragments: [],
	domainAliases: {},
	deliveryStyle: {
		verbosity: "balanced",
		language: "auto",
		includeEvidenceSummary: true,
		customNote: "",
	},
	evaporation: {
		snipThreshold: DEFAULT_EVAP_CONFIG.tiers.snip,
		pruneThreshold: DEFAULT_EVAP_CONFIG.tiers.prune,
		summarizeThreshold: DEFAULT_EVAP_CONFIG.tiers.summarize,
		protectedHeadLines: DEFAULT_EVAP_CONFIG.headLines,
		protectedTailLines: DEFAULT_EVAP_CONFIG.tailLines,
		budgetTokens: DEFAULT_EVAP_CONFIG.budgetTokens,
		protectedTokens: DEFAULT_EVAP_CONFIG.protectionTokens,
	},
};

export const EVAPORATION_BOUNDS: HarnessConfigSnapshot["evaporationBounds"] = {
	snipThreshold: { min: 10, max: 90 },
	pruneThreshold: { min: 20, max: 95 },
	summarizeThreshold: { min: 30, max: 99 },
	protectedHeadLines: { min: 1, max: 200 },
	protectedTailLines: { min: 1, max: 200 },
	budgetTokens: { min: 8192, max: 1048576 },
	protectedTokens: { min: 256, max: 65536 },
};

const STRICT_OBJECT = { additionalProperties: false } as const;
const INVISIBLE_CHAR_RE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;

const PromptFragmentSchema = Type.Object(
	{
		id: Type.String({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$" }),
		title: Type.String({ maxLength: MAX_FRAGMENT_TITLE }),
		content: Type.String({ maxLength: MAX_FRAGMENT_CONTENT }),
		enabled: Type.Boolean(),
	},
	STRICT_OBJECT,
);

function buildStrictOptionalMap(
	keys: Iterable<string>,
	valueSchema: ReturnType<typeof Type.Integer> | ReturnType<typeof Type.Array>,
) {
	return Type.Object(
		Object.fromEntries(Array.from(keys, (key) => [key, Type.Optional(valueSchema)])),
		STRICT_OBJECT,
	);
}

export const HarnessOverrideSchema = Type.Object(
	{
		promptFragments: Type.Optional(Type.Array(PromptFragmentSchema, { maxItems: MAX_PROMPT_FRAGMENTS })),
		domainAliases: Type.Optional(
			buildStrictOptionalMap(
				DOMAIN_IDS,
				Type.Array(Type.String({ minLength: 1, maxLength: MAX_ALIAS_LENGTH }), {
					maxItems: MAX_ALIASES_PER_DOMAIN,
				}),
			),
		),
		deliveryStyle: Type.Optional(
			Type.Object(
				{
					verbosity: Type.Optional(
						Type.Union([Type.Literal("concise"), Type.Literal("balanced"), Type.Literal("detailed")]),
					),
					language: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("zh"), Type.Literal("en")])),
					includeEvidenceSummary: Type.Optional(Type.Boolean()),
					customNote: Type.Optional(Type.String({ maxLength: MAX_CUSTOM_NOTE_LENGTH })),
				},
				STRICT_OBJECT,
			),
		),
		evaporation: Type.Optional(buildStrictOptionalMap(Object.keys(EVAPORATION_BOUNDS), Type.Integer())),
	},
	STRICT_OBJECT,
);

export function scanHarnessText(value: unknown, path = "override"): void {
	if (typeof value === "string") {
		if (value.includes("\0") || INVISIBLE_CHAR_RE.test(value)) {
			throw new Error(`Unsafe invisible or BiDi character in harness ${path}`);
		}
		const scan = scanMcpToolDefinitions("harness-override", [{ name: path, description: value }]);
		if (scan.blocked) {
			const detail = scan.findings
				.filter((item) => item.severity === "critical")
				.map((item) => item.ruleId)
				.join(", ");
			throw new Error(`Unsafe harness text blocked (${detail || "security-scan"}) at ${path}`);
		}
		return;
	}
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			scanHarnessText(value[i], `${path}[${i}]`);
		}
		return;
	}
	if (value && typeof value === "object") {
		for (const [key, child] of Object.entries(value)) {
			scanHarnessText(child, `${path}.${key}`);
		}
	}
}

export function validateOverridePayload(value: unknown): HarnessOverridePayload {
	if (!Value.Check(HarnessOverrideSchema, value)) {
		throw new Error("Invalid harness override: unknown field or schema violation");
	}
	scanHarnessText(value);
	const payload = value as HarnessOverridePayload;
	const ids = payload.promptFragments?.map((item) => item.id) ?? [];
	if (new Set(ids).size !== ids.length) {
		throw new Error("Duplicate promptFragment id");
	}
	return payload;
}

export function canonicalDigest(value: unknown): string {
	const json = JSON.stringify(value, (_key, item: unknown) =>
		item && typeof item === "object" && !Array.isArray(item)
			? Object.fromEntries(
					Object.entries(item).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
				)
			: item,
	);
	return createHash("sha256")
		.update(json ?? "undefined")
		.digest("hex");
}
