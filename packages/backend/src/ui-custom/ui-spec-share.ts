import {
	assertNoForbiddenKeys,
	canonicalDigest,
	redactSecrets,
	stripUrlCredentialsAndQuery,
	type UiSpecAction,
	type UiSpecV1,
	type UiViewActionRiskSummary,
	type UiViewExportResult,
	type UiViewImportPreviewResult,
	type UiViewShareBundleV1,
} from "@gyoungwe/drone-contracts";
import { autoFixUiSpec } from "./ui-spec-autofix";
import { analyzeUiSpecGraph, MAX_UI_SPEC_BYTES, validateUiSpecV1 } from "./ui-spec-schema";

const LOCAL_PATH_RE =
	/(?:(?:(?<![A-Za-z0-9+.-])[A-Za-z]:[\\/]|\\\\[A-Za-z0-9._-]+[\\/]|\/(?:Users|home|var|tmp|private|etc|opt|Volumes|mnt|root)\/|~\/)[^\s"'`,;)\]}]+)/gu;
const BUNDLE_KEYS = new Set(["format", "bundleVersion", "exportedAt", "spec", "redactionReport"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function scrubStringValue(
	text: string,
	cwdVariants: readonly string[],
	kinds: Set<string>,
	counter: { count: number },
): string {
	let out = text;
	for (const variant of cwdVariants) {
		if (variant && out.includes(variant)) {
			out = out.replaceAll(variant, "[project]");
			kinds.add("project-path");
			counter.count += 1;
		}
	}
	const afterPaths = out.replaceAll(LOCAL_PATH_RE, () => {
		kinds.add("local-path");
		counter.count += 1;
		return "[path]";
	});
	const afterUrl = stripUrlCredentialsAndQuery(afterPaths, "[redacted-url]");
	if (afterUrl !== afterPaths) {
		kinds.add("url-credentials");
		counter.count += 1;
	}
	return redactSecrets(
		afterUrl,
		(kind) => {
			kinds.add(`secret:${kind}`);
			counter.count += 1;
		},
		"[redacted]",
		{ highEntropy: false },
	);
}

function deepScrub(
	value: unknown,
	cwdVariants: readonly string[],
	kinds: Set<string>,
	counter: { count: number },
): unknown {
	if (typeof value === "string") return scrubStringValue(value, cwdVariants, kinds, counter);
	if (Array.isArray(value)) return value.map((item) => deepScrub(item, cwdVariants, kinds, counter));
	if (isPlainRecord(value)) {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) out[k] = deepScrub(v, cwdVariants, kinds, counter);
		return out;
	}
	return value;
}

/** Exports a validated `.drone-view.json` share bundle with local paths and credentials scrubbed. */
export function exportUiViewBundle(spec: UiSpecV1, options?: { readonly cwd?: string }): UiViewExportResult {
	const validated = validateUiSpecV1(spec);
	const cwdVariants = options?.cwd
		? [...new Set([options.cwd, options.cwd.replaceAll("\\", "/"), options.cwd.replaceAll("/", "\\")])]
		: [];
	const kinds = new Set<string>();
	const counter = { count: 0 };
	const scrubbed = validateUiSpecV1(deepScrub(validated, cwdVariants, kinds, counter));
	const redactionReport = { redactedCount: counter.count, kinds: [...kinds].sort() };
	const bundle: UiViewShareBundleV1 = {
		format: "drone-view",
		bundleVersion: 1,
		exportedAt: new Date().toISOString(),
		spec: scrubbed,
		redactionReport,
	};
	return { bundle, json: JSON.stringify(bundle, null, 2), redactionReport };
}

function summarizeAction(id: string, action: UiSpecAction): UiViewActionRiskSummary {
	switch (action.kind) {
		case "send_prompt":
			return { id, kind: action.kind, targetSummary: action.prompt.slice(0, 80), risk: "medium" };
		case "open_file":
			return { id, kind: action.kind, targetSummary: action.path, risk: "medium" };
		case "run_skill":
			return { id, kind: action.kind, targetSummary: action.skillSlug, risk: "medium" };
		case "open_route":
			return { id, kind: action.kind, targetSummary: action.route, risk: "low" };
		case "copy_text":
			return { id, kind: action.kind, targetSummary: `${action.text.length} chars`, risk: "low" };
		case "toggle_state":
			return { id, kind: action.kind, targetSummary: action.key, risk: "low" };
	}
}

/** Read-only inspected import preview for `.drone-view.json`; never writes to disk. */
export function previewUiViewImport(raw: unknown): UiViewImportPreviewResult {
	let parsed: unknown = raw;
	if (typeof raw === "string") {
		if (Buffer.byteLength(raw, "utf8") > MAX_UI_SPEC_BYTES) {
			throw new Error(`Import bundle exceeds max byte budget (${MAX_UI_SPEC_BYTES} bytes)`);
		}
		parsed = JSON.parse(raw);
	}
	assertNoForbiddenKeys(parsed, "uiViewImport");
	if (!isPlainRecord(parsed)) throw new Error("Import payload must be a JSON object");
	let rawSpec: unknown = parsed;
	if (Object.hasOwn(parsed, "format") || Object.hasOwn(parsed, "bundleVersion")) {
		for (const key of Object.keys(parsed)) {
			if (!BUNDLE_KEYS.has(key)) throw new Error(`Unexpected field in .drone-view.json bundle: ${key}`);
		}
		if (parsed.format !== "drone-view" || parsed.bundleVersion !== 1) {
			throw new Error(
				'Invalid .drone-view.json bundle header (expected format="drone-view", bundleVersion=1)',
			);
		}
		rawSpec = parsed.spec;
	}
	const { spec, warnings } = autoFixUiSpec(rawSpec);
	const stats = analyzeUiSpecGraph(spec);
	const actions = Object.entries(spec.actions ?? {}).map(([id, action]) => summarizeAction(id, action));
	const skills = new Set<string>(spec.metadata?.requiredSkills ?? []);
	for (const action of Object.values(spec.actions ?? {})) {
		if (action.kind === "run_skill") skills.add(action.skillSlug);
	}
	return {
		spec,
		previewHash: canonicalDigest(spec),
		riskSummary: {
			mounts: [...spec.mounts],
			elementCount: stats.elementCount,
			maxDepth: stats.maxDepth,
			primitiveTypes: stats.primitiveTypes,
			actions,
			externalLinks: stats.externalLinks,
			requiredSkills: [...skills].sort(),
			warnings: [...warnings],
		},
	};
}
