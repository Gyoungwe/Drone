// @vitest-environment node
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gateClientMessage } from "./tencil-gate";
import { clientGate, encodeClientText } from "./tencil-ws";

const PING = Buffer.from([0x89, 0x80, 0, 0, 0, 0]);

/** 一条文本消息拆成两帧（首帧 opcode 1 不带 FIN，续帧 opcode 0 带 FIN），掩码键全 0。 */
function fragmented(text: string): Buffer {
	const half = Math.floor(text.length / 2);
	const first = encodeClientText(text.slice(0, half));
	const rest = encodeClientText(text.slice(half));
	first.writeUInt8(0x01, 0);
	rest.writeUInt8(0x80, 0);
	return Buffer.concat([first, rest]);
}

/** 模拟 overlay → 转发口 → daemon：返回 daemon 实际收到的文本消息与控制帧数。 */
function relay(
	dir: string,
	bytes: Buffer,
	chunkSize: number,
	allowSend = false,
): { texts: string[]; controls: number } {
	const texts: string[] = [];
	let controls = 0;
	const daemon = clientGate(
		(frame) => {
			if ((frame.readUInt8(0) & 0x0f) >= 0x8) controls++;
		},
		(text) => {
			texts.push(text);
			return undefined;
		},
		() => undefined,
	);
	const tap = clientGate(
		(frame) => daemon(frame),
		(text) => gateClientMessage(dir, text, () => undefined, allowSend),
		() => undefined,
	);
	for (let i = 0; i < bytes.length; i += chunkSize) tap(bytes.subarray(i, i + chunkSize));
	return { texts, controls };
}

const mark = {
	type: "thread.create",
	id: "pin-1",
	pageUrl: "http://localhost:5173/",
	prompt: "间距太挤",
	providerThreadId: "claude-session-1",
	context: { selector: "span", components: [{ name: "HomeCards" }] },
};

/** overlay 依次发出：握手、分片的新标记、ping、三条会启动 agent 的消息、坏 JSON、改说明。 */
function overlayStream(): Buffer {
	const text = (message: object) => encodeClientText(JSON.stringify(message));
	return Buffer.concat([
		text({ type: "hello", protocol: 1, pageUrl: "http://localhost:5173/" }),
		fragmented(JSON.stringify(mark)),
		PING,
		text({ type: "drafts.send", drafts: [{ threadId: "pin-1", number: 1 }] }),
		text({ type: "thread.reply", threadId: "pin-1", text: "继续" }),
		text({ type: "thread.run.future", threadId: "pin-1" }),
		encodeClientText("not json"),
		text({ type: "thread.edit", threadId: "pin-1", prompt: "更挤了" }),
	]);
}

function expectRecords(dir: string): void {
	const lines = readFileSync(join(dir, "marks.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	const blocked = "blocked-send";
	expect(lines.map((line) => line.kind)).toEqual(["mark", blocked, blocked, blocked, blocked, "edit"]);
	expect(lines[0]).toMatchObject({ id: "pin-1", note: "间距太挤" });
	const blockedTypes = lines.slice(1, 5).map((line) => line.type);
	expect(blockedTypes).toEqual(["drafts.send", "thread.reply", "thread.run.future", null]);
	expect(lines[1].drafts).toEqual([{ threadId: "pin-1", number: 1 }]);
}

describe("Tencil hard gate", () => {
	let dir = "";
	beforeEach(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "tencil-gate-")));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it.each([1, 7, 4096])(
		"never lets an agent-starting message reach the daemon (chunks of %i bytes)",
		(size) => {
			const { texts, controls } = relay(dir, overlayStream(), size);
			const received = texts.map((text) => JSON.parse(text));
			expect(received.map((message) => message.type)).toEqual(["hello", "thread.create", "thread.edit"]);
			expect(received[1]).toMatchObject({ id: "pin-1", draft: true, prompt: "间距太挤" });
			expect(received[1]).not.toHaveProperty("providerThreadId");
			expect(controls).toBe(1);
			expectRecords(dir);
		},
	);

	it("forwards send and reply only when DRONE_TENCIL_ALLOW_SEND is on, still recording marks", () => {
		const { texts } = relay(dir, overlayStream(), 7, true);
		const types = texts.map((text) => JSON.parse(text).type);
		expect(types).toEqual(["hello", "thread.create", "drafts.send", "thread.reply", "thread.edit"]);
		const lines = readFileSync(join(dir, "marks.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		const kinds = lines.map((line) => line.kind);
		expect(kinds).toEqual(["mark", "send", "send", "blocked-send", "blocked-send", "edit"]);
		expect(lines[1].drafts).toEqual([{ threadId: "pin-1", number: 1 }]);
	});

	it("keeps an already-queued draft as a draft and records nothing for plain traffic", () => {
		const draft = JSON.stringify({ ...mark, providerThreadId: undefined, draft: true });
		expect(JSON.parse(gateClientMessage(dir, draft, () => undefined) ?? "{}")).toMatchObject({ draft: true });
		const settings = JSON.stringify({ type: "settings.update", batch: true });
		expect(gateClientMessage(dir, settings, () => undefined)).toBe(settings);
		expect(readFileSync(join(dir, "marks.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
	});

	it("drops the connection instead of forwarding part of an oversized message", () => {
		let overflowed = false;
		const forwarded: Buffer[] = [];
		const tap = clientGate(
			(bytes) => forwarded.push(bytes),
			(text) => text,
			() => {
				overflowed = true;
			},
		);
		tap(Buffer.alloc(25 * 1024 * 1024));
		expect(overflowed).toBe(true);
		expect(forwarded).toHaveLength(0);
		expect(existsSync(join(dir, "marks.jsonl"))).toBe(false);
	});
});
