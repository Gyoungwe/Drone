import { readFile } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { readChannelWatchEnabled } from "./config.ts";
import { contentHash, LoopGuard } from "./guard.ts";
import { defaultChannelRoot, ensureChannelRoot, validateTopic } from "./init.ts";
import { appendPost, MESSAGES_FILE } from "./post.ts";
import { buildSubsPayload, restoreSubscriptions, SUBSCRIPTION_CUSTOM_TYPE } from "./subscriptions.ts";
import { makeChannelTools } from "./tools.ts";
import { type ChannelWatchEvent, ChannelWatcher } from "./watcher.ts";

/** 唤醒消息模板（一行固定文案，不携带消息内容） */
export function buildWakeMessage(topic: string, at: Date = new Date(), root?: string): string {
	const p = (n: number): string => String(n).padStart(2, "0");
	const location = root ? `${root}/${topic}/${MESSAGES_FILE}` : `${topic}/${MESSAGES_FILE}`;
	return `[channel:${topic}] 有新消息（${p(at.getHours())}:${p(at.getMinutes())}:${p(at.getSeconds())}），请读 ${location} 查收。`;
}

export interface ChannelExtensionOptions {
	agentDir?: string;
	/** 显式覆盖频道根目录；默认 `<agentDir>/drone/channel`。 */
	channelRoot?: string;
	/** watcher 防抖窗口；未提供时使用生产默认值 3s。 */
	debounceMs?: number;
	/** 轮询间隔（默认 2000ms）。 */
	pollIntervalMs?: number;
	/** 开关读取（缺省 readChannelWatchEnabled(agentDir)） */
	isEnabled?: () => boolean;
	/** guard 时间函数（测试注入） */
	now?: () => number;
	/** 唤醒发送（缺省 pi.sendUserMessage） */
	sendWake?: (text: string) => void;
	/** notify（缺省 lastCtx.ui.notify） */
	notify?: (text: string) => void;
}

/**
 * Registers the `channel_*` collaboration tools and non-recursive polling watcher.
 * Default root is `<agentDir>/drone/channel`, usable in both Drone and plain Pi.
 */
interface ChannelRuntime {
	readonly pi: ExtensionAPI;
	readonly options: ChannelExtensionOptions;
	readonly resolveRoot: () => string;
	readonly enabled: () => boolean;
	readonly guard: LoopGuard;
	readonly sendWake: (text: string) => void;
	readonly subscriptions: Set<string>;
	active: boolean;
	watcher: ChannelWatcher | null;
	lastCtx: ExtensionContext | null;
	toolsBound: boolean;
}

function notifyChannel(rt: ChannelRuntime, text: string): void {
	try {
		if (rt.options.notify) {
			rt.options.notify(text);
			return;
		}
		rt.lastCtx?.ui?.notify?.(text, "warning");
	} catch {
		// best effort
	}
}

function persistSubscriptions(rt: ChannelRuntime): void {
	try {
		rt.pi.appendEntry(SUBSCRIPTION_CUSTOM_TYPE, buildSubsPayload(rt.subscriptions));
	} catch {
		// best effort
	}
}

function handleChannelWatchEvent(rt: ChannelRuntime, event: ChannelWatchEvent): void {
	try {
		if (!rt.active || !rt.subscriptions.has(event.topic)) return;
		if (basename(event.relPath) !== MESSAGES_FILE) return;
		const root = rt.resolveRoot();
		const abs = join(root, event.relPath);
		void (async () => {
			let hash: string;
			try {
				hash = contentHash(await readFile(abs, "utf8"));
			} catch {
				return;
			}
			if (!rt.guard.shouldDeliver(event.topic, event.relPath, hash, abs).deliver) return;
			rt.sendWake(buildWakeMessage(event.topic, new Date(), root));
			if (rt.guard.recordDelivered(event.topic, event.relPath, hash)) {
				notifyChannel(
					rt,
					`channel-watch：频道 [${event.topic}] 10 分钟内互触发达到上限，已暂停该频道的自动唤醒（防 token 环烧）。如需恢复，让模型重新执行 channel_subscribe(${event.topic})。`,
				);
			}
		})();
	} catch {
		// best effort
	}
}

async function ensureChannelWatcher(rt: ChannelRuntime): Promise<void> {
	if (rt.watcher) return;
	const w = new ChannelWatcher({
		channelRoot: rt.resolveRoot(),
		onEvent: (event) => handleChannelWatchEvent(rt, event),
		debounceMs: rt.options.debounceMs,
		pollIntervalMs: rt.options.pollIntervalMs,
	});
	await w.start();
	rt.watcher = w;
}

function stopChannelWatcher(rt: ChannelRuntime): void {
	if (!rt.watcher) return;
	rt.watcher.stop();
	rt.watcher = null;
}

function bindChannelTools(rt: ChannelRuntime): void {
	if (rt.toolsBound) return;
	rt.toolsBound = true;
	for (const tool of makeChannelTools({
		channelRoot: rt.resolveRoot(),
		getSubscriptions: () => new Set(rt.subscriptions),
		async subscribe(topic) {
			const invalid = validateTopic(topic);
			if (invalid) return { ok: false, error: invalid };
			const resumed = rt.guard.isPaused(topic);
			rt.guard.resumeTopic(topic);
			rt.subscriptions.add(topic);
			persistSubscriptions(rt);
			await ensureChannelRoot(rt.resolveRoot());
			await ensureChannelWatcher(rt);
			return { ok: true, resumed };
		},
		async post(topic, message, closed) {
			try {
				const sessionId = rt.lastCtx?.sessionManager.getSessionId();
				const file = await appendPost(rt.resolveRoot(), { topic, message, closed, sessionId });
				rt.guard.markSelfWrite(file);
				return { ok: true };
			} catch (err) {
				return { ok: false, error: err instanceof Error ? err.message : String(err) };
			}
		},
		unsubscribe(topic) {
			if (!rt.subscriptions.delete(topic)) return { ok: false, error: `未订阅频道 [${topic}]` };
			rt.guard.forgetTopic(topic);
			persistSubscriptions(rt);
			if (rt.subscriptions.size === 0) stopChannelWatcher(rt);
			return { ok: true };
		},
		pausedTopics: () => rt.guard.pausedTopicList(),
	})) {
		rt.pi.registerTool(tool);
	}
}

export function registerChannelExtension(pi: ExtensionAPI, options: ChannelExtensionOptions = {}): void {
	const resolveAgentDir = () => options.agentDir ?? getAgentDir();
	const rt: ChannelRuntime = {
		pi,
		options,
		resolveRoot: () => options.channelRoot ?? defaultChannelRoot(resolveAgentDir()),
		enabled: options.isEnabled ?? (() => readChannelWatchEnabled(resolveAgentDir())),
		guard: new LoopGuard({ now: options.now }),
		sendWake: options.sendWake ?? ((text: string) => pi.sendUserMessage(text, { deliverAs: "followUp" })),
		subscriptions: new Set<string>(),
		active: false,
		watcher: null,
		lastCtx: null,
		toolsBound: false,
	};

	pi.on("session_start", async (_event, ctx) => {
		try {
			if (!rt.enabled()) {
				rt.active = false;
				return;
			}
			rt.active = true;
			rt.lastCtx = ctx;
			await ensureChannelRoot(rt.resolveRoot());
			try {
				for (const topic of restoreSubscriptions(ctx.sessionManager.getEntries()))
					rt.subscriptions.add(topic);
			} catch {
				// empty subscriptions fallback
			}
			if (rt.subscriptions.size > 0) await ensureChannelWatcher(rt);
			bindChannelTools(rt);
		} catch {
			rt.active = false;
		}
	});
	pi.on("input", (event) => {
		if (event.source !== "extension") rt.guard.noteUserMessage();
		return undefined;
	});
	pi.on("tool_call", (event, ctx) => {
		if (event.toolName !== "write" && event.toolName !== "edit") return undefined;
		const input = event.input as { path?: unknown; file?: unknown };
		const raw = typeof input?.path === "string" ? input.path : input?.file;
		if (typeof raw === "string" && raw.length > 0) {
			rt.guard.markSelfWrite(isAbsolute(raw) ? raw : resolve(ctx.cwd, raw));
		}
		return undefined;
	});
	pi.on("session_shutdown", () => {
		stopChannelWatcher(rt);
		rt.guard.reset();
		rt.active = false;
	});
}
