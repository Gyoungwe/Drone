import {
	basenameOf,
	DELIVER_TOOL,
	type DeliveredFile,
	parseDeliveryArgs,
	type SubagentRunUi,
	type UIMessage,
} from "@drone/shared";

export interface DeliverableItem {
	file: DeliveredFile;
	source: "delivered" | "subagent" | "process";
	timestamp: number;
	version?: number;
	versionLabel?: string;
}

export interface DeliverableGroup {
	key: string;
	title: string;
	latest: DeliverableItem;
	history: readonly DeliverableItem[];
}

interface VersionInfo {
	base: string;
	version?: number;
	versionLabel?: string;
}

type TimestampedDeliveredFile = DeliveredFile & { endedAt?: number };

function canonicalArtifactPath(path: string): string | null {
	const trimmed = path.trim().replaceAll("\\", "/");
	if (!trimmed || hasControlCharacter(trimmed) || trimmed.startsWith("//")) return null;
	const windowsDrive = /^[a-z]:\//iu.exec(trimmed)?.[0];
	if (/^[a-z][a-z\d+.-]*:/iu.test(trimmed) && !windowsDrive) return null;
	const prefix = windowsDrive ?? (trimmed.startsWith("/") ? "/" : "");
	const remainder = prefix ? trimmed.slice(prefix.length) : trimmed;
	const parts = remainder.split("/").filter((part) => part && part !== ".");
	if (parts.length === 0 || parts.includes("..")) return null;
	return `${prefix}${parts.join("/")}`;
}

function hasControlCharacter(value: string): boolean {
	return [...value].some((character) => {
		const code = character.charCodeAt(0);
		return code < 32 || code === 127;
	});
}

function artifactPathKey(path: string): string {
	return /^[a-z]:\//iu.test(path) ? path.toLocaleLowerCase() : path;
}

function parseVersion(name: string): VersionInfo {
	const match = /^(.*?)(?:\s*[·_-]?\s*(v(?:ersion)?|rev(?:ision)?|修订版?|版本)\s*(\d+))(\.[^.]+)?$/iu.exec(
		name,
	);
	if (!match) return { base: name };
	const base = `${match[1] ?? ""}${match[4] ?? ""}`.trim();
	const version = Number(match[3]);
	const marker = match[2]?.toLowerCase().startsWith("修") || match[2] === "版本" ? "修订版" : "v";
	return Number.isFinite(version) ? { base, version, versionLabel: `${marker}${version}` } : { base: name };
}

function versionFor(file: DeliveredFile): VersionInfo {
	const titleVersion = parseVersion(file.title || basenameOf(file.path));
	if (titleVersion.version !== undefined) return titleVersion;
	const pathVersion = parseVersion(basenameOf(file.path));
	return pathVersion.version === undefined
		? titleVersion
		: { ...titleVersion, ...pathVersion, base: titleVersion.base };
}

function runTimestamp(run: SubagentRunUi, fallback: number): number {
	const lastActivity = Date.parse(run.lastActivityAt ?? "");
	if (Number.isFinite(lastActivity)) return lastActivity;
	const started = typeof run.startedAt === "number" ? run.startedAt : Date.parse(run.startedAt ?? "");
	return Number.isFinite(started) ? started : fallback;
}

function addItem(
	byPath: Map<string, DeliverableItem>,
	file: TimestampedDeliveredFile,
	source: DeliverableItem["source"],
	timestamp: number,
): void {
	const path = canonicalArtifactPath(file.path);
	if (!path) return;
	const normalizedFile = { path, title: file.title || basenameOf(path) };
	const normalizedTimestamp = Number.isFinite(timestamp) ? timestamp : 0;
	const version = versionFor(normalizedFile);
	const next: DeliverableItem = {
		file: normalizedFile,
		source,
		timestamp: normalizedTimestamp,
		...(version.version !== undefined ? { version: version.version } : {}),
		...(version.versionLabel ? { versionLabel: version.versionLabel } : {}),
	};
	const key = artifactPathKey(path);
	const previous = byPath.get(key);
	if (
		!previous ||
		(source === "delivered" && previous.source !== "delivered") ||
		(source === "subagent" && previous.source === "process") ||
		(source === previous.source && normalizedTimestamp > previous.timestamp)
	) {
		byPath.set(key, next);
	}
}

function addCompletedSubagentArtifacts(
	byPath: Map<string, DeliverableItem>,
	runs: readonly SubagentRunUi[],
	fallbackTimestamp: number,
): void {
	for (const run of runs) {
		if (run.status !== "done") continue;
		const timestamp = runTimestamp(run, fallbackTimestamp);
		for (const path of run.artifactPaths ?? [])
			addItem(byPath, { path, title: basenameOf(path) }, "subagent", timestamp);
	}
}

export function collectDeliverableItems(
	messages: readonly UIMessage[],
	streamingRuns: readonly SubagentRunUi[] = [],
	processArtifacts: readonly TimestampedDeliveredFile[] = [],
): DeliverableItem[] {
	const byPath = new Map<string, DeliverableItem>();
	for (const file of processArtifacts) addItem(byPath, file, "process", file.endedAt ?? 0);
	for (const message of messages) {
		if (message.kind === "assistant") {
			for (const tool of message.tools) {
				if (tool.name !== DELIVER_TOOL || tool.state !== "done") continue;
				for (const file of parseDeliveryArgs(tool.args))
					addItem(byPath, file, "delivered", tool.endedAt ?? message.timestamp);
			}
		} else if (message.kind === "subagent") {
			addCompletedSubagentArtifacts(byPath, message.runs, message.timestamp);
		}
	}
	addCompletedSubagentArtifacts(byPath, streamingRuns, 0);
	return [...byPath.values()].sort((a, b) => b.timestamp - a.timestamp);
}

function uniqueByPath(items: readonly DeliverableItem[]): DeliverableItem[] {
	const sourcePriority = { process: 0, subagent: 1, delivered: 2 } as const;
	const byPath = new Map<string, DeliverableItem>();
	for (const item of items) {
		const path = canonicalArtifactPath(item.file.path);
		if (!path) continue;
		const key = artifactPathKey(path);
		const normalized = { ...item, file: { ...item.file, path } };
		const previous = byPath.get(key);
		if (
			!previous ||
			sourcePriority[item.source] > sourcePriority[previous.source] ||
			(item.source === previous.source && item.timestamp > previous.timestamp)
		) {
			byPath.set(key, normalized);
		}
	}
	return [...byPath.values()];
}

function normalizedKey(value: string): string {
	return value.toLocaleLowerCase().replaceAll(/\s+/gu, " ").trim();
}

function latestFirst(items: DeliverableItem[]): DeliverableItem[] {
	return items.sort((a, b) => (b.version ?? -1) - (a.version ?? -1) || b.timestamp - a.timestamp);
}

export function groupDeliverables(items: readonly DeliverableItem[]): DeliverableGroup[] {
	const byBase = new Map<string, DeliverableItem[]>();
	for (const item of uniqueByPath(items)) {
		const key = normalizedKey(versionFor(item.file).base);
		const group = byBase.get(key);
		if (group) group.push(item);
		else byBase.set(key, [item]);
	}
	const groups: DeliverableGroup[] = [];
	for (const [key, files] of byBase) {
		const hasVersions = files.length > 1 && files.some((item) => item.version !== undefined);
		if (!hasVersions) {
			for (const item of files)
				groups.push({ key: item.file.path, title: item.file.title, latest: item, history: [] });
			continue;
		}
		const ordered = latestFirst([...files]);
		const latest = ordered[0];
		if (!latest) continue;
		groups.push({ key, title: versionFor(latest.file).base, latest, history: ordered.slice(1) });
	}
	return groups.sort((a, b) => b.latest.timestamp - a.latest.timestamp);
}
