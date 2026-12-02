import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { MemoryLayer } from "../memory/author";
import { memoryLedger } from "../memory/ledger";
import { decideMemoryPlacement, projectLayerAvailable } from "../memory/placement";
import { assertMemoryLayer, type MemoryToolHost } from "./memory-save";

export const MEMORY_NOTE_TOOL = "memory_note";

const noteParams = Type.Object(
	{
		action: Type.Optional(
			Type.Union([Type.Literal("add"), Type.Literal("forget")], {
				description: 'Default "add". "forget" with `id` removes a note you wrote yourself.',
			}),
		),
		title: Type.Optional(Type.String({ maxLength: 160, description: "One-line summary of the note." })),
		body: Type.Optional(Type.String({ maxLength: 2000, description: "What you found, stated plainly." })),
		claim: Type.Optional(
			Type.Union([Type.Literal("fact"), Type.Literal("judgment")], {
				description: '"fact" = checked fact (say how); "judgment" = your conclusion. Default "judgment".',
			}),
		),
		layer: Type.Optional(
			Type.Union([Type.Literal("project"), Type.Literal("global")], {
				description: 'Default: your bot definition\'s layer; without an open project only "global" exists.',
			}),
		),
		id: Type.Optional(Type.Integer({ minimum: 1, description: 'm: id of your own note (for "forget").' })),
	},
	{ additionalProperties: false },
);

export interface MemoryNoteDetails {
	action: "add" | "forget";
	id?: number;
	layer?: MemoryLayer;
	removed?: boolean;
}

type Ctx = { cwd: string; isProjectTrusted(): boolean; sessionManager: { getSessionId(): string } };

/**
 * bot 主动写观察（T661）：一条事实或判断，作者是当前会话的 bot（宿主从会话身份得到，不收参数）。
 * 只能删自己写的；系统自动记录与别人的条目都删不了。只在受信任项目开放。
 */
export function makeMemoryNoteTool(host: MemoryToolHost): ToolDefinition<typeof noteParams> {
	return {
		name: MEMORY_NOTE_TOOL,
		label: "Memory note",
		description:
			"Write a short note into shared memory so other bots and later runs can use it: a fact you checked or a judgment you made. Notes carry your bot id as author; you can only forget your own notes. To disagree with someone else's note, add a new note that refers to its m: id.",
		parameters: noteParams,
		execute: async (_id, params, _signal, _onUpdate, rawCtx): Promise<AgentToolResult<MemoryNoteDetails>> => {
			const ctx = rawCtx as unknown as Ctx;
			if (!ctx.isProjectTrusted()) throw new Error("memory_note is only available in trusted projects");
			const store = host.store();
			if (!store) throw new Error("memory is unavailable in this session");
			const writer = await host.writer(ctx.sessionManager.getSessionId());
			if (!writer?.author) throw new Error("memory_note needs a bot identity; this session has none");
			const ledger = memoryLedger(store);
			const projectAvailable = projectLayerAvailable(ctx.cwd);
			if (params.action === "forget") {
				if (!params.id) throw new Error('"forget" needs `id`');
				const layer = params.layer ?? (projectAvailable ? "project" : "global");
				assertMemoryLayer(writer.access, layer, "write");
				const removed = ledger.removeObservation(writer.author, layer, ctx.cwd, params.id);
				return {
					content: [{ type: "text", text: removed ? `已删除：m:${params.id}` : `未找到：m:${params.id}` }],
					details: { action: "forget", id: params.id, layer, removed },
				};
			}
			const title = params.title?.trim();
			if (!title) throw new Error("`title` is required");
			const body = params.body?.trim() ?? "";
			const placement = {
				text: `${title}\n${body}`,
				...(params.layer ? { requested: params.layer } : {}),
				...(writer.botDefault ? { botDefault: writer.botDefault } : {}),
				projectAvailable,
			};
			const sessionId = ctx.sessionManager.getSessionId();
			const kind = params.claim ?? "judgment";
			const placed = host.place
				? await host.place(placement, { sessionId, kind, title })
				: decideMemoryPlacement(placement);
			if (placed.layer === "skip") throw new Error(`note not saved: ${placed.reason}`);
			assertMemoryLayer(writer.access, placed.layer, "write");
			const id = ledger.addObservation(writer.author, placed.layer, ctx.cwd, {
				title,
				body,
				claim: kind,
				sessionId,
			});
			if (id === undefined) throw new Error("memory is turned off for this project");
			return {
				content: [{ type: "text", text: `已记下：m:${id}（${placed.layer}）` }],
				details: { action: "add", id, layer: placed.layer },
			};
		},
	};
}
