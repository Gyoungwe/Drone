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

function overlapsLockedText(candidate: string, existing: string): boolean {
	const a = normText(candidate);
	const b = normText(existing);
	if (!a || !b) return false;
	if (a === b) return true;
	if (a.length >= 8 && b.length >= 8 && (a.includes(b) || b.includes(a))) return true;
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
