import { boundedText, contentText, customRecords, type HarnessCustomRecord, record } from "./branch.ts";
import type { HarnessCheckpoint, HarnessSourceRef } from "./contract.ts";
import { projectBranchWorkState, resolveBranchObjective } from "./goal-carry.ts";

export const PROTECTED_STATE_MAX_CHARS = 500;
export const COMPACTION_STATE_CUSTOM_TYPE = "drone-compaction-state-v1" as const;

const PRIORITY_TOOLS = [
	"bash",
	"codemode",
	"subagent",
	"deliver_files",
	"tool_search",
	"read",
	"write",
	"edit",
	"todo",
	"manage_task",
] as const;

/** Selects goal-relevant active tool names from `pi.getActiveTools()`. */
export function selectCoreActiveTools(
	activeTools: readonly string[] | undefined,
	objective?: string,
): string[] {
	if (!activeTools || activeTools.length === 0) return [];
	const unique = [...new Set(activeTools.filter((t) => typeof t === "string" && t.trim()))];
	const activeSet = new Set(unique);
	const chosen: string[] = [];
	for (const name of PRIORITY_TOOLS) {
		if (activeSet.has(name)) chosen.push(name);
	}
	if (objective) {
		const lower = objective.toLowerCase();
		for (const name of unique) {
			if (!chosen.includes(name) && lower.includes(name.toLowerCase())) chosen.push(name);
		}
	}
	for (const name of unique) {
		if (chosen.length >= 10) break;
		if (!chosen.includes(name)) chosen.push(name);
	}
	return chosen.slice(0, 10);
}

/**
 * Builds a compact compaction-protected research state block (strictly <= 500 chars)
 * containing objective, pending items/deliverables, and real active tools from `getActiveTools()`.
 */
export function buildProtectedStateBlock(
	checkpoint: Pick<HarnessCheckpoint, "objective" | "deliverables" | "pendingItems" | "objectiveSourceId">,
	activeTools?: readonly string[],
	maxChars = PROTECTED_STATE_MAX_CHARS,
): string {
	const coreTools = selectCoreActiveTools(activeTools, checkpoint.objective);
	const totalActive = activeTools ? new Set(activeTools).size : 0;
	const srcTag = checkpoint.objectiveSourceId ? ` [src:${checkpoint.objectiveSourceId.slice(0, 24)}]` : "";
	const objLine = `目标${srcTag}：${boundedText(checkpoint.objective, 160) ?? "(无)"}`;
	const pendingLine = checkpoint.pendingItems?.length
		? `未完成：${checkpoint.pendingItems.slice(0, 4).join("；")}`
		: "";
	const delivLine = checkpoint.deliverables.length
		? `已交付：${checkpoint.deliverables.slice(0, 4).join("、")}`
		: "";
	const toolLine =
		totalActive > 0
			? `当前活动工具(${totalActive})：${coreTools.join(", ")}（以实时工具声明为准，勿误判工具缺失；短续接不继承审批）`
			: "当前活动工具：以实时工具声明为准（短续接不继承审批）";
	const lines = ["[受保护研究状态]", objLine, pendingLine, delivLine, toolLine].filter(Boolean);
	let block = lines.join("\n");
	if (block.length <= maxChars) return block;
	const budgetForObj = Math.max(40, maxChars - (block.length - objLine.length) - 4);
	const compactObj = `目标${srcTag}：${boundedText(checkpoint.objective, budgetForObj) ?? "(无)"}`;
	block = ["[受保护研究状态]", compactObj, pendingLine, delivLine, toolLine].filter(Boolean).join("\n");
	return block.length <= maxChars ? block : `${block.slice(0, Math.max(1, maxChars - 1))}…`;
}

function sourceRef(message: HarnessCustomRecord, kind: HarnessSourceRef["kind"]): HarnessSourceRef {
	return {
		kind,
		id: boundedText(message.id, 120),
		label: message.customType,
		timestamp: boundedText(message.timestamp, 80),
	};
}

/** Existing durable records are facts; this projection is navigation, never evidence. */
export function checkpointFromBranch(
	objective: string,
	epoch: number,
	branch: readonly unknown[],
	activeTools?: readonly string[],
	objectiveSourceId?: string,
): HarnessCheckpoint {
	const messages = customRecords(branch);
	const findings: string[] = [];
	const sources: HarnessSourceRef[] = [];
	for (const [customType, kind] of [
		["drone-task-status", "task"],
		["todo-reminder", "todo"],
		["drone-subagent-result", "subagent"],
	] as const) {
		const message = [...messages].reverse().find(
			(item) =>
				item.customType === customType ||
				// Keep reading historical `plugin-notice:<plugin>` task notices (matched in shared/task-status.ts).
				(kind === "task" && String(item.customType).startsWith("plugin-notice:")),
		);
		if (!message) continue;
		const content = contentText(message.content);
		if (content) findings.push(`${customType}: ${content}`);
		sources.push(sourceRef(message, kind));
	}
	for (const value of [...branch].reverse()) {
		const entry = record(value);
		if (entry?.type === "compaction" || entry?.type === "branch_summary") {
			sources.push({
				kind: "compaction",
				id: boundedText(entry.id, 120),
				label: String(entry.type),
				timestamp: boundedText(entry.timestamp, 80),
			});
			break;
		}
	}
	const resolved = resolveBranchObjective(branch);
	const finalObjective =
		boundedText(objective) ?? (resolved.objective || "Continue the current user request.");
	const finalSourceId = objectiveSourceId ?? resolved.sourceEntryId;
	if (finalSourceId) {
		sources.push({ kind: "message", id: finalSourceId, label: "objective" });
	}
	const projected = projectBranchWorkState(branch, finalObjective);
	const coreTools = selectCoreActiveTools(activeTools, finalObjective);
	const baseCheckpoint: HarnessCheckpoint = {
		version: 1,
		epoch: Math.max(0, Math.floor(epoch)),
		objective: finalObjective,
		...(finalSourceId ? { objectiveSourceId: finalSourceId } : {}),
		deliverables: projected.deliverables,
		...(projected.pendingItems.length ? { pendingItems: projected.pendingItems } : {}),
		findings: findings.slice(0, 8),
		workState:
			projected.completedDeliver && projected.pendingItems.length === 0 ? "delivered" : "in_progress",
		nextMove: projected.pendingItems[0]
			? `Complete pending item: ${projected.pendingItems[0]}`
			: "Continue the current request and verify the next observable result.",
		relevantFiles: projected.relevantFiles,
		...(coreTools.length ? { activeTools: coreTools } : {}),
		sources,
	};
	return {
		...baseCheckpoint,
		protectedState: buildProtectedStateBlock(baseCheckpoint, activeTools),
	};
}
