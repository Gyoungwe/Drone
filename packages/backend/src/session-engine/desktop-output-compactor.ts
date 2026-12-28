/** Managed `agent-desktop` middleware: snapshot defaults, `list_apps` denoising, and AX tree compaction/diff. */

const DESKTOP_TOOL_RE = /^mcp__(?:agent[-_]desktop|computer[-_]use)__(.+)$/iu;
const BACKGROUND_HELPER_RE =
	/\bHelper\b|\(Renderer\)|\(GPU\)|\(Plugin\)|\(Networking\)|com\.apple\.WebKit\.|XPCService/i;
const BACKGROUND_PRESENTATIONS = new Set(["background", "prohibited"]);
const NOISE_NODE_STATES = new Set(["visible", "showing", "sensitive", "focusable", "selectable", "opaque"]);
const SNAPSHOT_PREFIX_RE = /@[^:\s]+:/gu;
const DEFAULT_SNAPSHOT_TIMEOUT_MS = 12_000;
const MIN_SNAPSHOT_TIMEOUT_MS = 10_000;
const DEFAULT_SNAPSHOT_MAX_DEPTH = 8;
const MAX_CACHED_WINDOWS = 16;
const MAX_DIFF_CHANGE_RATIO = 0.4;
const MAX_LABEL_LEN = 120;

export interface DesktopAppEntry {
	readonly name: string;
	readonly bundleId?: string;
	readonly pid?: number;
}
interface SnapshotFrame {
	readonly snapshotId: string;
	readonly entries: ReadonlyMap<string, { readonly raw: string; readonly normalized: string }>;
}
type CompactorContentBlock =
	| { readonly type: "text"; readonly text: string }
	| { readonly type: "image"; readonly data: string; readonly mimeType: string };

const asRecord = (v: unknown): Record<string, unknown> | null =>
	v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const tryJson = (raw: string): unknown => {
	try {
		return JSON.parse(raw.trim());
	} catch {
		return undefined;
	}
};
const cleanShort = (raw: unknown): string => {
	if (typeof raw !== "string") return "";
	const s = raw.replaceAll(/\s+/gu, " ").trim();
	return s.length > MAX_LABEL_LEN ? `${s.slice(0, MAX_LABEL_LEN - 1)}…` : s;
};
const bareDesktopVerb = (toolName: string): string | null => {
	const m = DESKTOP_TOOL_RE.exec(toolName.trim());
	return m?.[1]
		? m[1]
				.trim()
				.toLowerCase()
				.replaceAll("-", "_")
				.replace(/^desktop_/u, "")
		: null;
};

/** Mutates `desktop_snapshot` input in-place with Electron-safe defaults without overriding explicit caller args. */
export function applyDesktopSnapshotDefaults(toolName: string, input: unknown): void {
	if (bareDesktopVerb(toolName) !== "snapshot") return;
	const rec = asRecord(input);
	if (!rec) return;
	if (
		typeof rec.timeout_ms !== "number" ||
		!Number.isFinite(rec.timeout_ms) ||
		rec.timeout_ms < MIN_SNAPSHOT_TIMEOUT_MS
	) {
		rec.timeout_ms = DEFAULT_SNAPSHOT_TIMEOUT_MS;
	}
	if (rec.compact === undefined) rec.compact = true;
	if (rec.max_depth === undefined) rec.max_depth = DEFAULT_SNAPSHOT_MAX_DEPTH;
}

export function isBackgroundHelperApp(raw: Record<string, unknown>): boolean {
	if (
		typeof raw.presentation === "string" &&
		BACKGROUND_PRESENTATIONS.has(raw.presentation.trim().toLowerCase())
	) {
		return true;
	}
	if (raw.is_active === true || raw.active === true || raw.frontmost === true || raw.has_windows === true)
		return false;
	for (const key of ["name", "app_name", "appName", "title", "bundle_id", "bundleId"]) {
		if (typeof raw[key] === "string" && BACKGROUND_HELPER_RE.test(raw[key])) return true;
	}
	return false;
}

export function parseAndFilterDesktopApps(
	rawJson: string,
): { readonly apps: DesktopAppEntry[]; readonly filteredCount: number } | null {
	const parsed = tryJson(rawJson);
	if (parsed === undefined) return null;
	const rec = asRecord(parsed);
	if (rec?.ok === false) return null;
	const dataObj = asRecord(rec?.data);
	const list = Array.isArray(parsed)
		? parsed
		: Array.isArray(rec?.data)
			? rec.data
			: Array.isArray(rec?.apps)
				? rec.apps
				: Array.isArray(dataObj?.apps)
					? dataObj.apps
					: null;
	if (!list) return null;
	const apps: DesktopAppEntry[] = [];
	let filteredCount = 0;
	for (const item of list) {
		const row = asRecord(item);
		if (!row) continue;
		if (isBackgroundHelperApp(row)) {
			filteredCount += 1;
			continue;
		}
		const name = cleanShort(row.name ?? row.app_name ?? row.appName ?? row.title) || "unknown";
		const bundleId = cleanShort(row.bundle_id ?? row.bundleId) || undefined;
		const pid = typeof row.pid === "number" && Number.isFinite(row.pid) ? row.pid : undefined;
		apps.push({ name, ...(bundleId ? { bundleId } : {}), ...(pid !== undefined ? { pid } : {}) });
	}
	return { apps, filteredCount };
}

function formatCompactApps(apps: readonly DesktopAppEntry[], filteredCount: number): string {
	const header = `应用列表（已过滤 ${filteredCount} 个后台辅助进程，共 ${apps.length} 个可用应用）:`;
	if (apps.length === 0) return `${header}\n(无可用用户应用)`;
	return `${header}\n${apps.map((a) => `- ${a.name}${a.bundleId ? ` (${a.bundleId})` : ""}${a.pid !== undefined ? ` [pid=${a.pid}]` : ""}`).join("\n")}`;
}

function collectNodeFlags(node: Record<string, unknown>): string[] {
	const flags: string[] = [];
	if (node.enabled === true) flags.push("enabled");
	else if (node.enabled === false) flags.push("disabled");
	for (const k of ["focused", "selected", "checked", "expanded"]) if (node[k] === true) flags.push(k);
	if (Array.isArray(node.states)) {
		for (const s of node.states) {
			if (typeof s !== "string") continue;
			const trimmed = s.trim();
			if (trimmed && !NOISE_NODE_STATES.has(trimmed.toLowerCase()) && !flags.includes(trimmed)) {
				flags.push(trimmed);
			}
		}
	}
	return flags;
}

function flattenAxTree(node: unknown, depth: number, out: string[]): void {
	if (Array.isArray(node)) {
		for (const child of node) flattenAxTree(child, depth, out);
		return;
	}
	const rec = asRecord(node);
	if (!rec) return;
	const role = cleanShort(rec.role ?? rec.type ?? rec.tag);
	const rawRef = rec.ref_id ?? rec.ref;
	const ref = typeof rawRef === "string" && rawRef.trim() ? rawRef.trim() : "";
	const label = cleanShort(rec.title ?? rec.name ?? rec.label ?? rec.description);
	const val =
		typeof rec.value === "string"
			? cleanShort(rec.value)
			: typeof rec.value === "number" && Number.isFinite(rec.value)
				? String(rec.value)
				: "";
	const flags = collectNodeFlags(rec);
	if (ref || role || label || val) {
		const parts = [
			ref,
			role || "node",
			label ? `"${label}"` : "",
			val ? `val="${val}"` : "",
			flags.length ? `[${flags.join(",")}]` : "",
		].filter(Boolean);
		out.push(`${"  ".repeat(depth)}${parts.join(" ")}`);
	}
	const children = rec.children ?? rec.elements ?? rec.nodes;
	if (Array.isArray(children)) for (const child of children) flattenAxTree(child, depth + 1, out);
}

function buildFrameEntries(lines: readonly string[]): Map<string, { raw: string; normalized: string }> {
	const counts = new Map<string, number>();
	const map = new Map<string, { raw: string; normalized: string }>();
	for (const line of lines) {
		const normalized = line.replaceAll(SNAPSHOT_PREFIX_RE, "@:");
		const keyBase = normalized.replace(/\s+val="[^"]*"/u, "").replace(/\s+\[[^\]]*\]$/u, "");
		const idx = (counts.get(keyBase) ?? 0) + 1;
		counts.set(keyBase, idx);
		map.set(`${keyBase}#${idx}`, { raw: line, normalized });
	}
	return map;
}

function extractSnapshotPayload(rawJson: string, input: unknown) {
	const top = asRecord(tryJson(rawJson));
	if (!top || top.ok === false) return null;
	const data = asRecord(top.data) ?? top;
	const tree = data.tree ?? data.root ?? data.children ?? data.elements ?? data.nodes;
	if (!tree) return null;
	const lines: string[] = [];
	flattenAxTree(tree, 0, lines);
	if (lines.length === 0) return null;
	const snapshotId =
		cleanShort(data.snapshot_id ?? data.snapshotId ?? top.snapshot_id ?? top.snapshotId ?? data.id) || "snap";
	const inObj = asRecord(input) ?? {};
	const winObj = asRecord(data.window) ?? {};
	const appKey = cleanShort(data.app ?? winObj.app ?? inObj.app) || "app";
	const winId = cleanShort(data.window_id ?? winObj.id ?? inObj.window_id ?? winObj.title) || "default";
	return { snapshotId, windowKey: `${appKey}::${winId}`, lines };
}

function extractSingleTextResult(
	event: unknown,
): { readonly text: string; readonly rest: CompactorContentBlock[] } | null {
	const rec = asRecord(event);
	if (!rec || rec.isError === true || !Array.isArray(rec.content)) return null;
	const textParts: string[] = [];
	const rest: CompactorContentBlock[] = [];
	for (const block of rec.content) {
		const b = asRecord(block);
		if (b?.type === "text" && typeof b.text === "string") textParts.push(b.text);
		else if (b?.type === "image" && typeof b.data === "string" && typeof b.mimeType === "string") {
			rest.push({ type: "image", data: b.data, mimeType: b.mimeType });
		}
	}
	return textParts.length > 0 ? { text: textParts.join("\n"), rest } : null;
}

/** Per-session bounded-LRU desktop MCP output compactor and incremental AX tree differ. */
export class DesktopOutputCompactor {
	private readonly frames = new Map<string, SnapshotFrame>();
	clear(): void {
		this.frames.clear();
	}
	private rememberFrame(windowKey: string, frame: SnapshotFrame): void {
		this.frames.delete(windowKey);
		this.frames.set(windowKey, frame);
		if (this.frames.size > MAX_CACHED_WINDOWS) {
			const oldest = this.frames.keys().next().value;
			if (oldest !== undefined) this.frames.delete(oldest);
		}
	}
	private compactSnapshot(rawJson: string, input: unknown): string | null {
		const payload = extractSnapshotPayload(rawJson, input);
		if (!payload) return null;
		const currEntries = buildFrameEntries(payload.lines);
		const prev = this.frames.get(payload.windowKey);
		this.rememberFrame(payload.windowKey, { snapshotId: payload.snapshotId, entries: currEntries });
		const fullText = `snapshot=${payload.snapshotId}\n${payload.lines.join("\n")}`;
		if (!prev) return fullText;
		const added: string[] = [];
		const changed: string[] = [];
		const removed: string[] = [];
		for (const [k, curr] of currEntries) {
			const old = prev.entries.get(k);
			if (!old) added.push(`+ ${curr.raw}`);
			else if (old.normalized !== curr.normalized) changed.push(`~ ${curr.raw}`);
		}
		for (const [k, old] of prev.entries) if (!currEntries.has(k)) removed.push(`- ${old.raw}`);
		const denom = Math.max(prev.entries.size, currEntries.size, 1);
		if ((added.length + changed.length + removed.length) / denom >= MAX_DIFF_CHANGE_RATIO) return fullText;
		const diffBody = [...added, ...changed, ...removed];
		const header = `snapshot=${payload.snapshotId} (diff vs ${prev.snapshotId}: +${added.length} added, ~${changed.length} changed, -${removed.length} removed)`;
		const diffText = diffBody.length > 0 ? `${header}\n${diffBody.join("\n")}` : `${header}\n(no changes)`;
		return diffText.length < fullText.length ? diffText : fullText;
	}
	compactToolResult(
		toolName: string,
		event: unknown,
		input?: unknown,
	): { readonly content: CompactorContentBlock[] } | undefined {
		const verb = bareDesktopVerb(toolName);
		if (verb !== "list_apps" && verb !== "snapshot") return undefined;
		const extracted = extractSingleTextResult(event);
		if (!extracted) return undefined;
		const compacted =
			verb === "list_apps"
				? (() => {
						const parsed = parseAndFilterDesktopApps(extracted.text);
						return parsed ? formatCompactApps(parsed.apps, parsed.filteredCount) : null;
					})()
				: this.compactSnapshot(extracted.text, input);
		return compacted ? { content: [{ type: "text", text: compacted }, ...extracted.rest] } : undefined;
	}
}
