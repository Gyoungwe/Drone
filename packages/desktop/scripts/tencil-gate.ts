// 开发态 Tencil 硬闸（T709，默认开启）：overlay → daemon 的每条消息先过这里。
// 会让 agent 开始执行的消息（drafts.send、thread.reply 及任何未列入白名单的类型）一律不转发，只在 marks.jsonl 记一行
// blocked-send；开发者显式设 DRONE_TENCIL_ALLOW_SEND=1 时 drafts.send、thread.reply 原样转发并记一行 send。新建标记一律改写成排队草稿（draft，去掉 providerThreadId），所以不管按什么键都不会把提示交给 agent。
import { appendRecord, recordMark } from "./tencil-marks";

/**
 * Tencil 0.15.2 客户端消息里不会启动 agent 的类型（按 daemon 的 ClientMessage 联合类型与处理分支核对）。
 * thread.create 另行改写成草稿；drafts.send、thread.reply 会启动 agent，不在此列。
 */
const PASS_THROUGH = new Set([
	"hello",
	"thread.edit",
	"thread.open",
	"thread.interrupt",
	"thread.resolve",
	"thread.delete",
	"thread.move",
	"provider.threads",
	"provider.models",
	"provider.pair",
	"project.choices",
	"project.select",
	"settings.update",
	"model.select",
	"update.start",
	"preferences.update",
]);

function parse(text: string, warn: (msg: string) => void): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(text);
		if (typeof value === "object" && value !== null && !Array.isArray(value)) return { ...value };
	} catch (error) {
		warn(`[tencil-gate] 无法解析 overlay 消息：${String(error)}`);
	}
	return undefined;
}

/** 返回要转发给 daemon 的文本；返回 undefined 表示拦下（不转发）。 */
export function gateClientMessage(
	dir: string,
	text: string,
	warn: (msg: string) => void,
	allowSend = false,
): string | undefined {
	const message = parse(text, warn);
	const type = message?.type;
	if (message && type === "thread.create") {
		recordMark(dir, text, warn);
		return JSON.stringify({ ...message, draft: true, providerThreadId: undefined });
	}
	if (message && typeof type === "string" && PASS_THROUGH.has(type)) {
		if (type === "thread.edit") recordMark(dir, text, warn);
		return text;
	}
	const send = allowSend && (type === "drafts.send" || type === "thread.reply");
	appendRecord(dir, {
		at: new Date().toISOString(),
		kind: send ? "send" : "blocked-send",
		type: typeof type === "string" ? type : null,
		threadId: message?.threadId,
		drafts: message?.drafts,
	});
	return send ? text : undefined;
}
