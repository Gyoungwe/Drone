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
	file: DeliveredFile,
	source: DeliverableItem["source"],
	timestamp: number,
): void {
	const version = versionFor(file);
	const next: DeliverableItem = {
		file: { ...file, title: file.title || basenameOf(file.path) },
		source,
		timestamp,
		...(version.version !== undefined ? { version: version.version } : {}),
		...(version.versionLabel ? { versionLabel: version.versionLabel } : {}),
	};
	const previous = byPath.get(file.path);
	if (
		!previous ||
		(source === "delivered" && previous.source !== "delivered") ||
		(source === "subagent" && previous.source === "process") ||
		(source === previous.source && timestamp > previous.timestamp)
	) {
		byPath.set(file.path, next);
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
	processArtifacts: readonly DeliveredFile[] = [],
): DeliverableItem[] {
	const byPath = new Map<string, DeliverableItem>();
	for (const file of processArtifacts) addItem(byPath, file, "process", Date.now());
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
	addCompletedSubagentArtifacts(byPath, streamingRuns, Date.now());
	return [...byPath.values()].sort((a, b) => b.timestamp - a.timestamp);
}

function uniqueByPath(items: readonly DeliverableItem[]): DeliverableItem[] {
	const sourcePriority = { process: 0, subagent: 1, delivered: 2 } as const;
	const byPath = new Map<string, DeliverableItem>();
	for (const item of items) {
		const previous = byPath.get(item.file.path);
		if (
			!previous ||
			sourcePriority[item.source] > sourcePriority[previous.source] ||
			(item.source === previous.source && item.timestamp > previous.timestamp)
		) {
			byPath.set(item.file.path, item);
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
