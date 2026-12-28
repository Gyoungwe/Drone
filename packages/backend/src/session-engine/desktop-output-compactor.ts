/** Managed `agent-desktop` middleware: snapshot defaults, `list_apps` denoising, and bounded AX tree compaction/diff. */

const DESKTOP_TOOL_RE = /^mcp__(?:agent[-_]desktop|computer[-_]use)__(.+)$/iu;
const BACKGROUND_HELPER_RE =
	/\bHelper\b|\(Renderer\)|\(GPU\)|\(Plugin\)|\(Networking\)|com\.apple\.WebKit\.|XPCService/i;
const SYSTEM_AGENT_NAME_RE = /(?:UIAgent|Agent|Daemon|Service|Launcher)$/i;
const BACKGROUND_PRESENTATIONS = new Set(["background", "prohibited"]);
const NOISE_NODE_STATES = new Set(["visible", "showing", "sensitive", "focusable", "selectable", "opaque"]);
const REF_TOKEN_RE = /@\S+\s+/gu;
const REF_SUFFIX_RE = /@[^:\s]+:(\S+)/u;
const DEFAULT_SNAPSHOT_TIMEOUT_MS = 12_000;
const MIN_SNAPSHOT_TIMEOUT_MS = 10_000;
const DEFAULT_SNAPSHOT_MAX_DEPTH = 8;
const MAX_CACHED_WINDOWS = 16;
const MAX_DIFF_CHANGE_RATIO = 0.4;
const MAX_LABEL_LEN = 120;
export const MAX_COMPACT_NODES = 600;
export const MAX_COMPACT_CHARS = 18_000;
const TRUNCATION_RESERVE_CHARS = 110;

export interface DesktopAppEntry {
	readonly name: string;
	readonly bundleId?: string;
	readonly pid?: number;
}
type FlatNode = { readonly line: string; readonly hasRef: boolean; readonly isLeaf: boolean };
type FrameEntry = { readonly raw: string; readonly normalized: string; readonly refSuffix: string };
type SnapshotFrame = { readonly snapshotId: string; readonly entries: ReadonlyMap<string, FrameEntry> };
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
	const pres = typeof raw.presentation === "string" ? raw.presentation.trim().toLowerCase() : "";
	if (pres && BACKGROUND_PRESENTATIONS.has(pres)) return true;
	const isForeground =
		pres === "foreground" ||
		raw.is_active === true ||
		raw.active === true ||
		raw.frontmost === true ||
		raw.has_windows === true;
	if (isForeground) return false;
	for (const key of ["name", "app_name", "appName", "title", "bundle_id", "bundleId"]) {
		if (typeof raw[key] === "string" && BACKGROUND_HELPER_RE.test(raw[key])) return true;
	}
	const bundleId = cleanShort(raw.bundle_id ?? raw.bundleId);
	if (!bundleId) return true;
	const name = cleanShort(raw.name ?? raw.app_name ?? raw.appName ?? raw.title);
	return Boolean(name && SYSTEM_AGENT_NAME_RE.test(name));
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
			const trimmed = typeof s === "string" ? s.trim() : "";
			if (trimmed && !NOISE_NODE_STATES.has(trimmed.toLowerCase()) && !flags.includes(trimmed))
				flags.push(trimmed);
		}
	}
	return flags;
}

function flattenAxTree(node: unknown, depth: number, out: FlatNode[]): void {
	if (Array.isArray(node)) {
		for (const child of node) flattenAxTree(child, depth, out);
		return;
	}
	const rec = asRecord(node);
	if (!rec) return;
	const children = rec.children ?? rec.elements ?? rec.nodes;
	const hasChildren = Array.isArray(children) && children.length > 0;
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
	// Collapse unlabeled, ref-less wrapper containers and descend at the same depth.
	if (!ref && !label && !val && hasChildren) {
		for (const child of children) flattenAxTree(child, depth, out);
		return;
	}
	const flags = collectNodeFlags(rec);
	if (ref || role || label || val) {
		const parts = [
			ref,
			role || "node",
			label ? `"${label}"` : "",
			val ? `val="${val}"` : "",
			flags.length ? `[${flags.join(",")}]` : "",
		].filter(Boolean);
		out.push({ line: `${"  ".repeat(depth)}${parts.join(" ")}`, hasRef: Boolean(ref), isLeaf: !hasChildren });
	}
	if (hasChildren) for (const child of children) flattenAxTree(child, depth + 1, out);
}

function selectBudgetedNodes(nodes: readonly FlatNode[], header: string): { lines: string[]; text: string } {
	let chosen = nodes;
	if (nodes.length > MAX_COMPACT_NODES) {
		const keep = new Set<number>();
		const addTier = (pred: (n: FlatNode) => boolean) => {
			for (let i = 0; i < nodes.length && keep.size < MAX_COMPACT_NODES; i += 1) {
				if (!keep.has(i) && pred(nodes[i] as FlatNode)) keep.add(i);
			}
		};
		addTier((n) => n.hasRef);
		addTier((n) => n.isLeaf);
		addTier(() => true);
		chosen = nodes.filter((_n, idx) => keep.has(idx));
	}
	const lines: string[] = [];
	const maxBodyChars = MAX_COMPACT_CHARS - header.length - TRUNCATION_RESERVE_CHARS;
	let used = 0;
	for (const item of chosen) {
		const nextLen = item.line.length + 1;
		if (lines.length > 0 && used + nextLen > maxBodyChars) break;
		lines.push(item.line);
		used += nextLen;
	}
	const truncated = lines.length < nodes.length;
	const footer = truncated
		? `\n[truncated: shown ${lines.length}/${nodes.length} nodes; narrow with desktop_find or max_depth/interactive_only]`
		: "";
	return { lines, text: `${header}\n${lines.join("\n")}${footer}` };
}

function buildFrameEntries(lines: readonly string[]): Map<string, FrameEntry> {
	const counts = new Map<string, number>();
	const map = new Map<string, FrameEntry>();
	for (const line of lines) {
		const refSuffix = REF_SUFFIX_RE.exec(line)?.[1] ?? "";
		const normalized = line.replaceAll(REF_TOKEN_RE, "");
		const keyBase = normalized.replace(/\s+val="[^"]*"/u, "").replace(/\s+\[[^\]]*\]$/u, "");
		const idx = (counts.get(keyBase) ?? 0) + 1;
		counts.set(keyBase, idx);
		map.set(`${keyBase}#${idx}`, { raw: line, normalized, refSuffix });
	}
	return map;
}

function extractSnapshotPayload(rawJson: string, input: unknown) {
	const top = asRecord(tryJson(rawJson));
	if (!top || top.ok === false) return null;
	const data = asRecord(top.data) ?? top;
	const tree = data.tree ?? data.root ?? data.children ?? data.elements ?? data.nodes;
	if (!tree) return null;
	const nodes: FlatNode[] = [];
	flattenAxTree(tree, 0, nodes);
	if (nodes.length === 0) return null;
	const snapshotId =
		cleanShort(data.snapshot_id ?? data.snapshotId ?? top.snapshot_id ?? top.snapshotId ?? data.id) || "snap";
	const inObj = asRecord(input) ?? {};
	const winObj = asRecord(data.window) ?? {};
	const appKey = cleanShort(data.app ?? winObj.app ?? inObj.app) || "app";
	const winId = cleanShort(data.window_id ?? winObj.id ?? inObj.window_id ?? winObj.title) || "default";
	return { snapshotId, windowKey: `${appKey}::${winId}`, nodes };
}

function extractBlocks(blocks: unknown): {
	readonly texts: string[];
	readonly rest: CompactorContentBlock[];
} {
	const texts: string[] = [];
	const rest: CompactorContentBlock[] = [];
	if (!Array.isArray(blocks)) return { texts, rest };
	for (const block of blocks) {
		const b = asRecord(block);
		if (b?.type === "text" && typeof b.text === "string") texts.push(b.text);
		else if (b?.type === "image" && typeof b.data === "string" && typeof b.mimeType === "string") {
			rest.push({ type: "image", data: b.data, mimeType: b.mimeType });
		}
	}
	return { texts, rest };
}

function extractSingleTextResult(
	event: unknown,
): { readonly text: string; readonly rest: CompactorContentBlock[] } | null {
	const rec = asRecord(event);
	if (!rec || rec.isError === true) return null;
	const contentBlocks = extractBlocks(rec.content);
	const sc = rec.structuredContent;
	if (sc !== undefined) {
		const scObj = asRecord(sc);
		if (scObj?.isError === true) return null;
		if (scObj && Array.isArray(scObj.content)) {
			const scBlocks = extractBlocks(scObj.content);
			if (scBlocks.texts.length > 0) {
				return {
					text: scBlocks.texts.join("\n"),
					rest: contentBlocks.rest.length ? contentBlocks.rest : scBlocks.rest,
				};
			}
		}
		if (scObj && scObj.structuredContent !== undefined) {
			return { text: JSON.stringify(scObj.structuredContent), rest: contentBlocks.rest };
		}
		if (typeof sc === "string" && sc.trim()) return { text: sc, rest: contentBlocks.rest };
		if (scObj || Array.isArray(sc)) return { text: JSON.stringify(sc), rest: contentBlocks.rest };
	}
	return contentBlocks.texts.length > 0
		? { text: contentBlocks.texts.join("\n"), rest: contentBlocks.rest }
		: null;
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
		const full = selectBudgetedNodes(payload.nodes, `snapshot=${payload.snapshotId}`);
		const currEntries = buildFrameEntries(full.lines);
		const prev = this.frames.get(payload.windowKey);
		this.rememberFrame(payload.windowKey, { snapshotId: payload.snapshotId, entries: currEntries });
		if (!prev) return full.text;
		const added: string[] = [];
		const changed: string[] = [];
		const removed: string[] = [];
		let refsShifted = false;
		for (const [k, curr] of currEntries) {
			const old = prev.entries.get(k);
			if (!old) added.push(`+ ${curr.raw}`);
			else if (old.normalized !== curr.normalized) changed.push(`~ ${curr.raw}`);
			else if (old.refSuffix && curr.refSuffix && old.refSuffix !== curr.refSuffix) refsShifted = true;
		}
		for (const [k, old] of prev.entries) if (!currEntries.has(k)) removed.push(`- ${old.raw}`);
		const denom = Math.max(prev.entries.size, currEntries.size, 1);
		if ((added.length + changed.length + removed.length) / denom >= MAX_DIFF_CHANGE_RATIO) return full.text;
		const shiftNote = refsShifted ? `; refs shifted, use @${payload.snapshotId}:*` : "";
		const header = `snapshot=${payload.snapshotId} (diff vs ${prev.snapshotId}: +${added.length} added, ~${changed.length} changed, -${removed.length} removed${shiftNote})`;
		const diffBody = [...added, ...changed, ...removed];
		const diffText = diffBody.length > 0 ? `${header}\n${diffBody.join("\n")}` : `${header}\n(no changes)`;
		return diffText.length < full.text.length && diffText.length <= MAX_COMPACT_CHARS ? diffText : full.text;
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
