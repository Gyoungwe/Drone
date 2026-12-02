import type { BotMemoryAccess } from "@drone/shared";
import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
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
	/** bot 定义里两层记忆的开放程度；缺省 = 两层都可读写（与以前一致）。 */
	access?: BotMemoryAccess;
}

const LAYER_NAMES: Record<MemoryLayer, string> = { project: "项目", global: "全局" };

/**
 * 按 bot 定义的记忆开放程度判定一次读或写：off 读写都拒，read 只拒写。返回拒绝说明（给模型看的中文），
 * 可以时返回 undefined。默认层落在不可写的层时同样拒绝，不悄悄改写到另一层。
 */
export function memoryLayerRefusal(
	access: BotMemoryAccess | undefined,
	layer: MemoryLayer,
	op: "read" | "write",
): string | undefined {
	const mode = access?.[layer] ?? "readwrite";
	if (mode === "off") return `这个 bot 的${LAYER_NAMES[layer]}记忆已关闭（bot 定义里设定），不能读写。`;
	if (op === "write" && mode === "read")
		return `这个 bot 对${LAYER_NAMES[layer]}记忆只有读权限（bot 定义里设定），不能写入、修改或删除。`;
	return undefined;
}

/** 有拒绝说明就抛出（错误照常上抛给模型）。 */
export function assertMemoryLayer(
	access: BotMemoryAccess | undefined,
	layer: MemoryLayer,
	op: "read" | "write",
) {
	const refusal = memoryLayerRefusal(access, layer, op);
	if (refusal) throw new Error(refusal);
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
	writer: MemoryWriter | undefined,
): Promise<AgentToolResult<MemorySaveDetails>> {
	const file = params.file;
	const actor = writer?.author ?? null;
	const op = params.action === "read" ? "read" : "write";
	if (!file) throw new Error(`"${params.action}" needs \`file\``);
	if (!store) {
		if (params.action === "read") throw new Error("memory read is unavailable here");
		assertMemoryLayer(writer?.access, "project", op);
		const removed = forgetMemory(ctx.cwd, file);
		return {
			content: text(removed ? `已撤销记忆：${file}` : `未找到记忆：${file}`),
			details: { action: "forget", file, removed },
		};
	}
	const ledger = memoryLedger(store);
	const layer = layerOfFile(params, ctx.cwd);
	assertMemoryLayer(writer?.access, layer, op);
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
			if (params.action === "forget" || params.action === "read")
				return forgetOrRead(params, ctx, store, writer);
			return saveMemory(params, { ctx, store, writer, sessionId, place: host?.place });
		},
	};
}

type SaveParams = Static<typeof memorySaveParams>;
interface SaveContext {
	ctx: Ctx;
	store: MemoryStore | undefined;
	writer: MemoryWriter | undefined;
	sessionId: string | undefined;
	place: MemoryPlacementJudge | undefined;
}

/** 写一条 feedback / user 记忆：先定层（决策模型或确定性规则），再按 bot 的记忆开放程度判定能否写。 */
async function saveMemory(
	params: SaveParams,
	save: SaveContext,
): Promise<AgentToolResult<MemorySaveDetails>> {
	const { ctx, store, writer, sessionId } = save;
	const actor = writer?.author ?? null;
	const type = params.type;
	const name = params.name?.trim();
	const body = params.body?.trim();
	if (type !== "feedback" && type !== "user") throw new Error('type must be "feedback" or "user"');
	if (!name || !body) throw new Error("`name` and `body` are required");
	const placement = {
		text: body,
		...(params.layer ? { requested: params.layer } : {}),
		...(writer?.botDefault ? { botDefault: writer.botDefault } : {}),
		projectAvailable: projectLayerAvailable(ctx.cwd),
	};
	const placed = save.place
		? await save.place(placement, { sessionId, kind: type, title: name })
		: decideMemoryPlacement(placement);
	if (placed.layer === "skip") throw new Error(`memory not saved: ${placed.reason}`);
	assertMemoryLayer(writer?.access, placed.layer, "write");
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
