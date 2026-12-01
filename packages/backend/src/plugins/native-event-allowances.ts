import { type PluginRuntimeSource, sameSource } from "./plugin-source";

/** 插件原生事件询问的操作名前缀（`native-session-facade.ts` 发起的 write 询问）。 */
const NATIVE_EVENT = "native:event:";

/** 询问框的回答：拒绝、只这一次、本会话允许（后者只对原生事件询问提供）。 */
export type PluginApprovalAnswer = boolean | "session";

/** 原生事件询问的事件名；其他询问（工具、能力调用、启动后台）返回 undefined。 */
export function nativeEventName(operation: string | undefined): string | undefined {
	return operation?.startsWith(NATIVE_EVENT) ? operation.slice(NATIVE_EVENT.length) || undefined : undefined;
}

interface SessionKey {
	/** 宿主登记的那个会话条目（换会话、重开会话都是新对象）。 */
	readonly identity: object;
	readonly scope: { readonly sessionId: string };
}

interface Allowance {
	readonly source: PluginRuntimeSource;
	readonly event: string;
}

/**
 * 「本会话允许」（T685）：同一会话、同一插件（同一份安装来源）、同一事件名，再触发时不再询问。
 * 只在内存里；不跨会话、不跨插件、不跨事件名。插件后台停下（停用、升级、卸载）、会话切权限模式时清空；
 * 应用重启即是新实例。「拒绝」不经这里，不记住。
 */
export class NativeEventAllowances {
	private readonly sessions = new Map<string, { identity: object; allowances: Allowance[] }>();

	covers(session: SessionKey, source: PluginRuntimeSource, operation: string | undefined): boolean {
		const event = nativeEventName(operation);
		const entry = this.sessions.get(session.scope.sessionId);
		if (!event || !entry || entry.identity !== session.identity) return false;
		return entry.allowances.some((item) => item.event === event && sameSource(item.source, source));
	}

	allow(session: SessionKey, source: PluginRuntimeSource, operation: string | undefined): void {
		const event = nativeEventName(operation);
		if (!event) throw new Error("Only native plugin event prompts can be allowed for a session");
		const current = this.sessions.get(session.scope.sessionId);
		const entry =
			current?.identity === session.identity ? current : { identity: session.identity, allowances: [] };
		entry.allowances.push({ source, event });
		this.sessions.set(session.scope.sessionId, entry);
	}

	/** 会话切权限模式或结束时调用。 */
	clearSession(sessionId: string): void {
		this.sessions.delete(sessionId);
	}

	/** 插件后台停下（停用、升级、卸载）时调用。 */
	clearPlugin(pluginId: string): void {
		for (const entry of this.sessions.values())
			entry.allowances = entry.allowances.filter((item) => item.source.pluginId !== pluginId);
	}

	/** 配置/包切换后清掉已不再可用或来源已变的插件条目（含会话仍开着时的停用）。 */
	clearUnavailable(isAvailable: (source: PluginRuntimeSource) => boolean): void {
		for (const entry of this.sessions.values())
			entry.allowances = entry.allowances.filter((item) => isAvailable(item.source));
	}
}
