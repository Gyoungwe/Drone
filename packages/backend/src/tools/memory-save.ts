import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { canModify, type MemoryActor, type MemoryLayer } from "../memory/author";
import { memoryLedger } from "../memory/ledger";
import { decideMemoryPlacement, type MemoryPlacementJudge, projectLayerAvailable } from "../memory/placement";
import type { MemoryStore } from "../memory/store";
import { forgetMemory, memoryDir, readMemoryFile, writeMemoryEntry } from "../project/project-memory";

export const MEMORY_SAVE_TOOL = "memory_save";

const layerParam = Type.Optional(
	Type.Union([Type.Literal("project"), Type.Literal("global")], {
		description:
			'"project" = this project\'s .pi/memory; "global" = your cross-project memory. Default: your bot definition\'s layer; without an open project only "global" exists.',
	}),
);

const memorySaveParams = Type.Object({
	action: Type.Optional(
		Type.Union([Type.Literal("save"), Type.Literal("forget"), Type.Literal("read")], {
			description:
				'Default "save". "forget" with `file` removes a memory you wrote yourself; "read" with `file` returns its full text.',
		}),
	),
	type: Type.Optional(
		Type.Union([Type.Literal("feedback"), Type.Literal("user")], {
			description:
				'"feedback" = how the user wants work done (e.g. citation style GB/T 7714); "user" = stable facts about the user. Other types are not writable.',
		}),
	),
	name: Type.Optional(Type.String({ maxLength: 80, description: "Short title of the memory." })),
	description: Type.Optional(
		Type.String({ maxLength: 200, description: "One-line summary used in MEMORY.md." }),
	),
	body: Type.Optional(
		Type.String({ maxLength: 2000, description: "The preference or fact, stated plainly." }),
	),
	claim: Type.Optional(
		Type.Union([Type.Literal("fact"), Type.Literal("judgment")], {
			description:
				'"fact" = checked fact; "judgment" = your conclusion (others will verify it). Default "judgment".',
		}),
	),
	layer: layerParam,
	file: Type.Optional(
		Type.String({ maxLength: 120, description: 'File returned by a previous save (for "forget"/"read").' }),
	),
});

export interface MemorySaveDetails {
	action: "save" | "forget" | "read";
	file: string;
	name?: string;
	removed?: boolean;
	layer?: MemoryLayer;
	/** 同名条目属于别人：没有覆盖，另起了文件名。 */
	renamed?: boolean;
}

/** 宿主给工具的会话身份（作者绝不来自工具参数）。 */
export interface MemoryWriter {
	author: MemoryActor;
	/** bot 定义里的默认层。 */
	botDefault?: MemoryLayer;
}

export interface MemoryToolHost {
	store: () => MemoryStore | undefined;
	writer: (sessionId: string) => Promise<MemoryWriter | undefined>;
	/** 记忆归属（决策模型落点，只会更严）；缺省用确定性规则。 */
	place?: MemoryPlacementJudge;
}

type Ctx = { cwd: string; isProjectTrusted(): boolean; sessionManager?: { getSessionId(): string } };
type Params = { action?: "save" | "forget" | "read"; file?: string; layer?: MemoryLayer };

const text = (value: string) => [{ type: "text" as const, text: value }];

/** forget / read 没给层时：本项目有这个文件就用项目层，否则全局层。 */
function layerOfFile(params: Params, cwd: string): MemoryLayer {
	if (params.layer) return params.layer;
	return projectLayerAvailable(cwd) && readMemoryFile(memoryDir(cwd), params.file ?? "") !== undefined
		? "project"
		: "global";
}

async function forgetOrRead(
	params: Params,
	ctx: Ctx,
	store: MemoryStore | undefined,
	actor: MemoryActor,
): Promise<AgentToolResult<MemorySaveDetails>> {
	const file = params.file;
	if (!file) throw new Error(`"${params.action}" needs \`file\``);
	if (!store) {
		if (params.action === "read") throw new Error("memory read is unavailable here");
		const removed = forgetMemory(ctx.cwd, file);
		return {
			content: text(removed ? `已撤销记忆：${file}` : `未找到记忆：${file}`),
			details: { action: "forget", file, removed },
		};
	}
	const ledger = memoryLedger(store);
	const layer = layerOfFile(params, ctx.cwd);
	if (params.action === "read") {
		const entry = ledger.listFiles(layer, ctx.cwd).find((item) => item.file === file);
		if (!entry) return { content: text(`未找到记忆：${file}`), details: { action: "read", file, layer } };
		const payload = { ...entry, author: entry.author ?? null, claim: entry.claim ?? null };
		return { content: text(JSON.stringify(payload)), details: { action: "read", file, layer } };
	}
	const removed = ledger.removeFile(actor, layer, ctx.cwd, file);
	return {
		content: text(removed ? `已撤销记忆：${file}` : `未找到记忆：${file}`),
		details: { action: "forget", file, removed, layer },
	};
}

/**
 * 模型自写的文件型记忆（项目层 `.pi/memory` 或全局层）。只写 feedback/user，只在受信任项目开放。
 * 作者由宿主从会话身份得到；只能删、改自己写的；别人的同名条目不覆盖，另起文件名并在结果里说明。
 * 没有宿主（兼容入口）时按早期记录落盘：只能动同样没有作者的条目。
 */
export function makeOwnedMemorySaveTool(host?: MemoryToolHost): ToolDefinition<typeof memorySaveParams> {
	return {
		name: MEMORY_SAVE_TOOL,
		label: "Memory",
		description:
			"Remember a durable user preference or fact (only types feedback/user) in this project's .pi/memory or your global memory. Call only when the user states a lasting preference or explicitly asks you to remember something; never for task state. You can only forget or update memories you wrote yourself. Only available in trusted projects.",
		parameters: memorySaveParams,
		execute: async (_id, params, _signal, _onUpdate, rawCtx): Promise<AgentToolResult<MemorySaveDetails>> => {
			const ctx = rawCtx as unknown as Ctx;
			if (!ctx.isProjectTrusted()) throw new Error("memory_save is only available in trusted projects");
			const store = host?.store();
			const sessionId = ctx.sessionManager?.getSessionId();
			const writer = host && sessionId ? await host.writer(sessionId) : undefined;
			const actor = writer?.author ?? null;
			if (params.action === "forget" || params.action === "read")
				return forgetOrRead(params, ctx, store, actor);
			const type = params.type;
			const name = params.name?.trim();
			const body = params.body?.trim();
			if (type !== "feedback" && type !== "user") throw new Error('type must be "feedback" or "user"');
			if (!name || !body) throw new Error("`name` and `body` are required");
			const projectAvailable = projectLayerAvailable(ctx.cwd);
			const placement = {
				text: body,
				...(params.layer ? { requested: params.layer } : {}),
				...(writer?.botDefault ? { botDefault: writer.botDefault } : {}),
				projectAvailable,
			};
			const placed = host?.place
				? await host.place(placement, { sessionId, kind: type, title: name })
				: decideMemoryPlacement(placement);
			if (placed.layer === "skip") throw new Error(`memory not saved: ${placed.reason}`);
			const entry = {
				type,
				name,
				description: params.description?.trim() || name,
				body,
				...(actor ? { claim: params.claim ?? ("judgment" as const) } : {}),
			};
			const saved = store
				? memoryLedger(store).saveFile(actor, placed.layer, ctx.cwd, entry)
				: compatWrite(ctx.cwd, entry, placed.layer);
			const note = saved.renamed ? `\n同名记忆是别人记的，没有覆盖，已另存为 ${saved.file}。` : "";
			return {
				content: text(
					`已记住：${name}\n(file: ${saved.file}; layer: ${placed.layer}; undo with action "forget")${note}`,
				),
				details: { action: "save", file: saved.file, name, layer: placed.layer, renamed: saved.renamed },
			};
		},
	};
}

/** 没有观察库（兼容入口）时只有项目层，按早期记录写。 */
function compatWrite(
	cwd: string,
	entry: Parameters<typeof writeMemoryEntry>[1],
	layer: MemoryLayer,
): { file: string; renamed: boolean } {
	if (layer !== "project") throw new Error("global memory is unavailable here");
	return writeMemoryEntry(memoryDir(cwd), entry, (existing) => canModify(null, existing.author ?? null));
}

/** 公开形状（`plugin-api` CoreHostPort.makeMemorySaveTool）不变：没有宿主身份的兼容入口。 */
export function makeMemorySaveTool(): ToolDefinition<typeof memorySaveParams> {
	return makeOwnedMemorySaveTool();
}
