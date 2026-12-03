import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { BOT_ID_PATTERN } from "../bots/identity";
import { createLogger } from "../log";
import { droneDir } from "../storage/drone-dir";
import { validateTopic } from "../tools/channel-watch/init";
import { MESSAGES_FILE } from "../tools/channel-watch/post";

const log = createLogger("global-channel");

/** 全局频道根：程序数据目录（agentDir，开发版与正式版各一份）下，不在任何项目里。 */
export const GLOBAL_CHANNEL_DIR = "channel";
export const globalChannelRoot = (agentDir: string) => join(droneDir(agentDir), GLOBAL_CHANNEL_DIR);

/** 频道里的一条消息（`## 时间 · 来源` 标题 + 正文 + `---`，与项目频道同一格式）。 */
export interface ChannelMessage {
	topic: string;
	/** 第几条（从 1 起；文件只追加，序号稳定）。 */
	ordinal: number;
	body: string;
	/** 正文第一行开头的 `@bot编号`（可以有几个）。 */
	mentions: string[];
	hash: string;
	/** 宿主写入的（标题行的签名用本进程内存里的密钥核对通过）；只有这样的消息能唤醒 bot。 */
	signed: boolean;
}

const mac = (key: Buffer, topic: string, head: string, body: string) =>
	createHmac("sha256", key).update(`${topic}\0${head}\0${body}`).digest();

/**
 * 宿主写入的一条消息：标题行末尾带签名，密钥只在宿主进程内存里，模型用文件工具或命令行直接写进来的
 * 消息核对不过。正文行首的 `## ` 转义成 `\## `，一条消息不会被切成两条。
 */
export function hostEntry(key: Buffer, topic: string, message: string, at = new Date()): string {
	const body = message.trim().replace(/^## /gm, "\\## ");
	const head = `## ${at.toISOString()} · host`;
	return `${head} · sig=${mac(key, topic, head, body).toString("hex")}\n\n${body}\n\n---\n`;
}

function signedBy(key: Buffer | undefined, topic: string, head: string, body: string): boolean {
	const match = key ? /^(## .*) · sig=([0-9a-f]{64})$/.exec(head) : null;
	return (
		!!key &&
		!!match?.[1] &&
		timingSafeEqual(mac(key, topic, match[1], body), Buffer.from(match[2] ?? "", "hex"))
	);
}

/** 把 MESSAGES.md 切成条目：每条以 `## ` 开头的标题行起，到下一条标题为止。 */
export function parseMessages(topic: string, text: string, key?: Buffer): ChannelMessage[] {
	const blocks = text.split(/^(?=## )/m).filter((block) => block.startsWith("## "));
	return blocks.map((block, index) => {
		const body = block
			.replace(/^## .*\n/, "")
			.replace(/\n-{3,}\s*$/, "")
			.trim();
		const first = body.split("\n", 1)[0] ?? "";
		const lead = first.match(/^(?:@[A-Za-z0-9_-]+[\s,]*)+/)?.[0] ?? "";
		const mentions = [...lead.matchAll(/@([A-Za-z0-9_-]+)/g)]
			.map((match) => match[1] ?? "")
			.filter((id) => BOT_ID_PATTERN.test(id));
		return {
			topic,
			ordinal: index + 1,
			body,
			mentions: [...new Set(mentions)],
			hash: createHash("sha256").update(block).digest("hex").slice(0, 16),
			signed: signedBy(key, topic, block.split("\n", 1)[0] ?? "", body),
		};
	});
}

export interface GlobalChannelOptions {
	root: string;
	/** 宿主签名的密钥（只在内存里）；不给时没有消息算宿主写入的。 */
	key?: Buffer;
	/** 有文件变化时交给分派器（只给出变化的主题与它的全部消息；去重与游标归分派器）。 */
	onMessages: (topic: string, messages: ChannelMessage[]) => Promise<void>;
	/** 对账间隔（缺省 1 秒）。 */
	intervalMs?: number;
}

/**
 * 全局频道的宿主监听：只轮询（每秒 stat 各主题的 MESSAGES.md），不用任何 fs.watch，
 * 所以关闭就是清一个计时器，不会卡主进程（T658）。宿主持有一份，随应用启停，不随会话开关。
 */
export class GlobalChannelWatcher {
	private timer: NodeJS.Timeout | null = null;
	private readonly seen = new Map<string, string>();
	private scanning: Promise<void> | null = null;

	constructor(private readonly options: GlobalChannelOptions) {}

	async start(): Promise<void> {
		if (this.timer) return;
		await mkdir(this.options.root, { recursive: true });
		this.timer = setInterval(() => void this.scan(), this.options.intervalMs ?? 1000);
		this.timer.unref?.();
		await this.scan();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}

	/** 正在跑的那次对账结束（没有就立即）。 */
	idle(): Promise<void> {
		return this.scanning ?? Promise.resolve();
	}

	/** 对账一次（测试与启动时直接调用）；同一时刻只跑一份。 */
	scan(): Promise<void> {
		this.scanning ??= this.scanOnce()
			.catch((error: unknown) => log.warn("global channel scan failed", { error: String(error) }))
			.finally(() => {
				this.scanning = null;
			});
		return this.scanning;
	}

	private async scanOnce(): Promise<void> {
		let topics: string[];
		try {
			topics = (await readdir(this.options.root, { withFileTypes: true }))
				.filter((entry) => entry.isDirectory() && validateTopic(entry.name) === null)
				.map((entry) => entry.name);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		for (const topic of topics) {
			const file = join(this.options.root, topic, MESSAGES_FILE);
			const signature = await stat(file).then(
				(st) => (st.isFile() ? `${st.mtimeMs}:${st.size}` : undefined),
				() => undefined,
			);
			if (!signature || this.seen.get(topic) === signature) continue;
			const messages = parseMessages(topic, await readFile(file, "utf8"), this.options.key);
			await this.options.onMessages(topic, messages);
			this.seen.set(topic, signature);
		}
	}
}
