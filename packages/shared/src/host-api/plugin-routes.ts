import { type Static, Type } from "typebox";
import type { KnowledgeUiEvent } from "../knowledge";
import type { ZoteroLocalWriteStatus, ZoteroStatus } from "../zotero";
import { defineDomain } from "./define";

/**
 * Neutral plugin routing.
 *
 * The host coordinates a fixed set of route groups over one channel. Everything
 * inside a group — the operation names beyond the allowlist, their schemas and
 * their validation — belongs to the plugin that owns the group. Adding an
 * operation is therefore one entry in the host's route table, not a new method,
 * schema, IPC channel or generated projection.
 *
 * The envelope stays opaque on purpose: restating a plugin schema here would
 * make the host a second owner of it and let the two copies drift.
 */
export const PluginRouteDomain = Type.Union([
	Type.Literal("knowledge"),
	Type.Literal("daily"),
	Type.Literal("zotero"),
]);

export type PluginRouteDomain = Static<typeof PluginRouteDomain>;

/** One call inside a route group: the operation name plus its opaque payload. */
export interface PluginRouteCall {
	readonly operation: string;
	readonly input?: unknown;
}

/**
 * One routed call on the wire. The group is part of the envelope and is closed
 * to the allowlist, so a mistyped group never reaches another implementation.
 */
export const PluginRouteInput = Type.Object(
	{
		domain: PluginRouteDomain,
		operation: Type.String({ minLength: 1, maxLength: 128 }),
		input: Type.Optional(Type.Unknown()),
	},
	{ additionalProperties: false },
);

export type PluginRouteInput = Static<typeof PluginRouteInput>;

/** The routed groups plus the host's broadcast of plugin UI events. */
export const PluginRoutesContract = defineDomain("pluginRoutes", {
	methods: {
		invoke: {
			args: Type.Tuple([PluginRouteInput]),
			result: Type.Unknown(),
		},
	},
	events: {
		event: Type.Unsafe<KnowledgeUiEvent>({ type: "object" }),
	},
});

/** The `window.pi` methods projected from the routed contract (plugin-api 2.x names). */
export interface PluginRoutesApi {
	invokeKnowledge(route: PluginRouteCall): Promise<unknown>;
	invokeDaily(route: PluginRouteCall): Promise<unknown>;
	invokeZotero(route: PluginRouteCall): Promise<unknown>;
	/** 知识事件订阅：宿主向所有窗口广播失效与评审打开通知 */
	onKnowledgeEvent(cb: (event: KnowledgeUiEvent) => void): () => void;
	/** Zotero 连接状态（宿主自己的技能设置面板用；插件走 invokeZotero 路由） */
	getZoteroStatus(): Promise<ZoteroStatus>;
	/** Zotero 本地写入授权状态（宿主自己的技能设置面板用） */
	getZoteroLocalWrite(): Promise<ZoteroLocalWriteStatus>;
}
