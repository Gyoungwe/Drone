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
export function registerChannelExtension(pi: ExtensionAPI, options: ChannelExtensionOptions = {}): void {
	const resolveAgentDir = () => options.agentDir ?? getAgentDir();
	const resolveRoot = () => options.channelRoot ?? defaultChannelRoot(resolveAgentDir());
	const enabled = options.isEnabled ?? (() => readChannelWatchEnabled(resolveAgentDir()));
	const guard = new LoopGuard({ now: options.now });
	const sendWake =
		options.sendWake ?? ((text: string) => pi.sendUserMessage(text, { deliverAs: "followUp" }));

	let active = false;
	let watcher: ChannelWatcher | null = null;
	let lastCtx: ExtensionContext | null = null;
	let toolsBound = false;
	const subscriptions = new Set<string>();

	const notify = (text: string): void => {
		try {
			if (options.notify) {
				options.notify(text);
				return;
			}
			lastCtx?.ui?.notify?.(text, "warning");
		} catch {
			// best effort
		}
	};

	const persist = (): void => {
		try {
			pi.appendEntry(SUBSCRIPTION_CUSTOM_TYPE, buildSubsPayload(subscriptions));
		} catch {
			// best effort
		}
	};

	const onWatchEvent = (event: ChannelWatchEvent): void => {
		try {
			if (!active || !subscriptions.has(event.topic)) return;
			if (basename(event.relPath) !== MESSAGES_FILE) return;
			const root = resolveRoot();
			const abs = join(root, event.relPath);
			void (async () => {
				let hash: string;
				try {
					hash = contentHash(await readFile(abs, "utf8"));
				} catch {
					return;
				}
				const decision = guard.shouldDeliver(event.topic, event.relPath, hash, abs);
				if (!decision.deliver) return;
				sendWake(buildWakeMessage(event.topic, new Date(), root));
				const pausedNow = guard.recordDelivered(event.topic, event.relPath, hash);
				if (pausedNow) {
					notify(
						`channel-watch：频道 [${event.topic}] 10 分钟内互触发达到上限，已暂停该频道的自动唤醒（防 token 环烧）。如需恢复，让模型重新执行 channel_subscribe(${event.topic})。`,
					);
				}
			})();
		} catch {
			// best effort
		}
	};

	const ensureWatcher = async (): Promise<void> => {
		if (watcher) return;
		const w = new ChannelWatcher({
			channelRoot: resolveRoot(),
			onEvent: onWatchEvent,
			debounceMs: options.debounceMs,
			pollIntervalMs: options.pollIntervalMs,
		});
		await w.start();
		watcher = w;
	};

	const stopWatcher = (): void => {
		if (watcher) {
			watcher.stop();
			watcher = null;
		}
	};

	const bindTools = (): void => {
		if (toolsBound) return;
		toolsBound = true;
		for (const tool of makeChannelTools({
			channelRoot: resolveRoot(),
			getSubscriptions: () => new Set(subscriptions),
			async subscribe(topic) {
				const invalid = validateTopic(topic);
				if (invalid) return { ok: false, error: invalid };
				const resumed = guard.isPaused(topic);
				guard.resumeTopic(topic);
				subscriptions.add(topic);
				persist();
				await ensureChannelRoot(resolveRoot());
				await ensureWatcher();
				return { ok: true, resumed };
			},
			async post(topic, message, closed) {
				try {
					const sessionId = lastCtx?.sessionManager.getSessionId();
					const file = await appendPost(resolveRoot(), { topic, message, closed, sessionId });
					guard.markSelfWrite(file);
					return { ok: true };
				} catch (err) {
					return { ok: false, error: err instanceof Error ? err.message : String(err) };
				}
			},
			unsubscribe(topic) {
				if (!subscriptions.delete(topic)) return { ok: false, error: `未订阅频道 [${topic}]` };
				guard.forgetTopic(topic);
				persist();
				if (subscriptions.size === 0) stopWatcher();
				return { ok: true };
			},
			pausedTopics: () => guard.pausedTopicList(),
		})) {
			pi.registerTool(tool);
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		try {
			if (!enabled()) {
				active = false;
				return;
			}
			active = true;
			lastCtx = ctx;
			await ensureChannelRoot(resolveRoot());
			try {
				const restored = restoreSubscriptions(ctx.sessionManager.getEntries());
				for (const topic of restored) subscriptions.add(topic);
			} catch {
				// empty subscriptions fallback
			}
			if (subscriptions.size > 0) {
				await ensureWatcher();
			}
			bindTools();
		} catch {
			active = false;
		}
	});

	pi.on("input", (event) => {
		try {
			if (event.source === "extension") return;
			guard.noteUserMessage();
			return undefined;
		} catch {
			return undefined;
		}
	});

	pi.on("tool_call", (event, ctx) => {
		try {
			if (event.toolName !== "write" && event.toolName !== "edit") return undefined;
			const input = event.input as { path?: unknown; file?: unknown };
			const raw = typeof input?.path === "string" ? input.path : input?.file;
			if (typeof raw !== "string" || raw.length === 0) return undefined;
			const abs = isAbsolute(raw) ? raw : resolve(ctx.cwd, raw);
			guard.markSelfWrite(abs);
			return undefined;
		} catch {
			return undefined;
		}
	});

	pi.on("session_shutdown", () => {
		try {
			stopWatcher();
			guard.reset();
			active = false;
		} catch {
			// best effort
		}
	});
}
