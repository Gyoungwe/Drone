import {
	extractSubagentRuns,
	type ImageInput,
	isSubagentRunSettled,
	type PublicProgressStep,
	parseExpandedSkillInvocation,
	progressDisplay,
	publicTimeline,
	reportedUsage,
	type SessionMessage,
	type SessionToolCall,
	type SubagentPanelRun,
	type SubagentRunData,
	subagentRunDataFromPanelRun,
} from "@drone/shared";
import { blockImages, blockText, blockThinking, blockToolCalls, type RawMessage } from "./messages";
import { externalizeDisplayImage } from "./session-media";

export interface PanelRunSlot {
	runs: SubagentRunData[];
	index: number;
}

/** show_image toolResult.details → { images, paths }（兼容旧单图 { path, image } 与外置 mediaId 形状；不符返回 null） */
function showImageFromDetails(details: unknown): { images: ImageInput[]; paths: string[] } | null {
	const d = details as { paths?: unknown; images?: unknown; path?: unknown; image?: unknown } | undefined;
	const toImage = (raw: unknown): ImageInput | null => {
		const img = raw as
			| { data?: unknown; mimeType?: unknown; mediaId?: unknown; width?: unknown; height?: unknown }
			| undefined;
		if (typeof img?.mimeType !== "string") return null;
		const hasData = typeof img.data === "string" && img.data.length > 0;
		const hasMediaId = typeof img.mediaId === "string" && img.mediaId.length > 0;
		if (!hasData && !hasMediaId) return null;
		return {
			data: typeof img.data === "string" ? img.data : "",
			mimeType: img.mimeType,
			...(hasMediaId ? { mediaId: img.mediaId as string } : {}),
			...(typeof img.width === "number" && img.width > 0 ? { width: img.width } : {}),
			...(typeof img.height === "number" && img.height > 0 ? { height: img.height } : {}),
		};
	};
	if (Array.isArray(d?.images)) {
		const images = d.images.map(toImage).filter((img): img is ImageInput => img !== null);
		if (images.length === 0) return null;
		const paths = Array.isArray(d?.paths) ? d.paths.filter((p): p is string => typeof p === "string") : [];
		return { images, paths };
	}
	const legacy = toImage(d?.image);
	if (!legacy) return null;
	return { images: [legacy], paths: typeof d?.path === "string" ? [d.path] : [] };
}

export function upsertPanelRun(
	out: SessionMessage[],
	panelRuns: Map<string, PanelRunSlot>,
	run: SubagentPanelRun,
	timestamp: number,
): void {
	const data = subagentRunDataFromPanelRun(run);
	const existing = panelRuns.get(run.runId);
	if (existing) {
		existing.runs[existing.index] = data;
		return;
	}
	const row = out.find(
		(message): message is Extract<SessionMessage, { role: "subagent" }> =>
			message.role === "subagent" && message.runs.some((item) => item.panel?.dispatchId === run.dispatchId),
	);
	if (row) {
		row.runs.push(data);
		panelRuns.set(run.runId, { runs: row.runs, index: row.runs.length - 1 });
		return;
	}
	const runs = [data];
	out.push({ role: "subagent", runs, timestamp });
	panelRuns.set(run.runId, { runs, index: 0 });
}

/** Pair completed public status with its declaring assistant, not result arrival order. */
export function indexProgressStatuses(rawMessages: readonly RawMessage[]): {
	progressByMessage: WeakMap<RawMessage, PublicProgressStep[]>;
	pairedStatuses: Set<RawMessage>;
} {
	const progressByMessage = new WeakMap<RawMessage, PublicProgressStep[]>();
	const owners = new Map<string, { message: RawMessage; blockIndex: number }>();
	const pairedStatuses = new Set<RawMessage>();
	for (const raw of rawMessages) {
		if (raw.role === "user") owners.clear();
		if (raw.role === "assistant" && Array.isArray(raw.content)) {
			for (const [blockIndex, block] of raw.content.entries()) {
				if (block.type === "toolCall" && block.name === "set_status" && block.id) {
					owners.set(block.id, { message: raw, blockIndex });
				}
			}
		}
		if (raw.role !== "toolResult" || raw.toolName !== "set_status" || !raw.toolCallId) continue;
		const owner = owners.get(raw.toolCallId);
		if (!owner) continue;
		pairedStatuses.add(raw);
		const progress = raw.isError ? undefined : progressDisplay(raw.details);
		const existing = (progressByMessage.get(owner.message) || []).filter(
			(step) => step.id !== raw.toolCallId,
		);
		if (progress) existing.push({ id: raw.toolCallId, blockIndex: owner.blockIndex, progress });
		progressByMessage.set(owner.message, existing);
	}
	return { progressByMessage, pairedStatuses };
}

export function appendUserMessage(out: SessionMessage[], raw: RawMessage): void {
	const sourceText = blockText(raw.content);
	const invocation = parseExpandedSkillInvocation(sourceText);
	out.push({
		role: "user",
		text: invocation ? (invocation.args ?? "") : sourceText,
		thinking: "",
		tools: [],
		images: blockImages(raw.content),
		timestamp: raw.timestamp ?? Date.now(),
		...(invocation ? { skill: { name: invocation.name, args: invocation.args }, sourceText } : {}),
	});
}

function appendTimelineParts(
	out: SessionMessage[],
	raw: RawMessage,
	cycleId: string,
	usage: ReturnType<typeof reportedUsage>,
	parts: ReturnType<typeof publicTimeline<SessionToolCall>>,
): void {
	for (const [index, part] of parts.entries()) {
		out.push({
			role: "assistant",
			cycleId,
			text: part.kind === "text" ? part.text : "",
			thinking: part.kind === "meta" ? part.thinking : "",
			tools: part.kind === "meta" ? part.tools : [],
			images: [],
			timestamp: raw.timestamp ?? Date.now(),
			...(part.kind === "progress" ? { progress: part.progress } : {}),
			...(index === 0 && usage ? { usage } : {}),
			...(index === parts.length - 1 && raw.stopReason ? { stopReason: raw.stopReason } : {}),
			...(index === parts.length - 1 && typeof raw.errorMessage === "string" && raw.errorMessage.length > 0
				? { errorMessage: raw.errorMessage }
				: {}),
		});
	}
}

function errorFields(raw: RawMessage): { stopReason?: string; errorMessage?: string } {
	return {
		...(raw.stopReason ? { stopReason: raw.stopReason } : {}),
		...(typeof raw.errorMessage === "string" && raw.errorMessage.length > 0
			? { errorMessage: raw.errorMessage }
			: {}),
	};
}

function appendSplitAssistantMessage(
	out: SessionMessage[],
	raw: RawMessage,
	cycleId: string,
	usage: ReturnType<typeof reportedUsage>,
	text: string,
	thinking: string,
	preTools: SessionToolCall[],
	postTools: SessionToolCall[],
): void {
	const timestamp = raw.timestamp ?? Date.now();
	if (text || preTools.length > 0) {
		out.push({
			role: "assistant",
			...(usage ? { usage } : {}),
			cycleId,
			text,
			thinking,
			tools: preTools,
			images: [],
			timestamp,
		});
	}
	out.push({
		role: "assistant",
		text: "",
		thinking: "",
		cycleId,
		tools: postTools,
		images: [],
		timestamp,
		...errorFields(raw),
	});
}

export function appendAssistantMessage(
	out: SessionMessage[],
	raw: RawMessage,
	cycleId: string,
	toolById: Map<string, SessionToolCall>,
	steps: PublicProgressStep[] | undefined,
): void {
	const usage = reportedUsage(raw);
	const content = Array.isArray(raw.content) ? raw.content : [];
	const toolBlocks = blockToolCalls(content).filter((block) => block.tool.name !== "set_status");
	const tools = toolBlocks.map((b) => b.tool);
	for (const tool of tools) toolById.set(tool.id, tool);
	const rawText = blockText(raw.content);
	const hasVisibleText = rawText.trim().length > 0;
	const text = hasVisibleText ? rawText : "";
	const textIndex = content.findIndex(
		(c) => c?.type === "text" && typeof c.text === "string" && c.text.trim().length > 0,
	);
	if (steps?.length) {
		const parts = publicTimeline({
			text,
			thinking: blockThinking(content),
			tools,
			steps,
			textBlockIndex: textIndex < 0 ? null : textIndex,
		});
		appendTimelineParts(out, raw, cycleId, usage, parts);
		return;
	}
	const postBlocks = hasVisibleText && textIndex >= 0 ? toolBlocks.filter((b) => b.index > textIndex) : [];
	if (postBlocks.length > 0) {
		const preTools = toolBlocks.filter((b) => b.index < textIndex).map((b) => b.tool);
		appendSplitAssistantMessage(
			out,
			raw,
			cycleId,
			usage,
			text,
			blockThinking(content),
			preTools,
			postBlocks.map((b) => b.tool),
		);
		return;
	}
	const message: SessionMessage = {
		role: "assistant",
		...(raw.hostStatus ? { hostStatus: true } : {}),
		...(usage ? { usage } : {}),
		cycleId,
		text,
		thinking: blockThinking(content),
		tools,
		images: [],
		timestamp: raw.timestamp ?? Date.now(),
		...errorFields(raw),
	};
	if (
		message.text ||
		message.thinking ||
		message.tools.length > 0 ||
		message.stopReason === "error" ||
		message.stopReason === "session_event" ||
		message.usage
	) {
		out.push(message);
	}
}

export function applyToolResult(
	out: SessionMessage[],
	raw: RawMessage,
	toolById: Map<string, SessionToolCall>,
	pairedStatuses: ReadonlySet<RawMessage>,
	mediaAgentDir?: string,
): void {
	if (raw.toolName === "set_status" && !raw.isError && !pairedStatuses.has(raw)) {
		const progress = progressDisplay(raw.details);
		if (progress) {
			out.push({
				role: "assistant",
				text: "",
				thinking: "",
				tools: [],
				images: [],
				timestamp: raw.timestamp ?? Date.now(),
				progress,
			});
		}
	}
	const tool = raw.toolCallId ? toolById.get(raw.toolCallId) : undefined;
	if (!tool) return;
	tool.output = blockText(raw.content);
	tool.isError = raw.isError === true;
	if (typeof raw.timestamp === "number") tool.endedAt = raw.timestamp;
	if (tool.name === "edit" && !tool.isError) {
		const patch = (raw.details as { patch?: unknown } | undefined)?.patch;
		if (typeof patch === "string" && patch.length > 0) tool.diff = patch;
	}
	if (tool.name === "show_image" && !tool.isError) {
		const shown = showImageFromDetails(raw.details);
		if (shown) {
			const images = mediaAgentDir
				? shown.images.map((image) => {
						try {
							return externalizeDisplayImage(image, { agentDir: mediaAgentDir });
						} catch {
							return image;
						}
					})
				: shown.images;
			out.push({
				role: "image",
				images,
				paths: shown.paths,
				timestamp: raw.timestamp ?? Date.now(),
			});
		}
	}
	if (!tool.isError) {
		const runs = extractSubagentRuns(raw.details);
		if (runs) out.push({ role: "subagent", runs, timestamp: raw.timestamp ?? Date.now() });
	}
}

export function markAbortedPanelRuns(
	panelRuns: ReadonlyMap<string, PanelRunSlot>,
	liveSubagentRunIds?: ReadonlySet<string>,
): void {
	for (const [runId, slot] of panelRuns) {
		const data = slot.runs[slot.index];
		const panel = data?.panel;
		if (!data || !panel || isSubagentRunSettled(panel.status) || liveSubagentRunIds?.has(runId)) continue;
		const aborted: SubagentPanelRun = {
			...panel,
			status: "aborted",
			queuePosition: undefined,
			pendingApprovalIds: [],
		};
		slot.runs[slot.index] = subagentRunDataFromPanelRun(aborted);
	}
}
