// 开发态 Tencil 转发口的 WebSocket 帧编解码（T709）：客户端 → daemon 方向按完整消息过闸，
// 文本消息交给闸门决定改写或丢弃后重新编码；控制帧原样转发；二进制消息与超大消息一律不转发。

const MAX_MESSAGE_BYTES = 24 * 1024 * 1024;

interface Frame {
	opcode: number;
	fin: boolean;
	payload: Buffer;
	size: number;
}

/** 读一帧 WebSocket 帧（客户端帧带掩码）；数据还不完整时返回 undefined。 */
function readFrame(buf: Buffer): Frame | undefined {
	if (buf.length < 2) return undefined;
	const first = buf.readUInt8(0);
	const second = buf.readUInt8(1);
	let length = second & 0x7f;
	let offset = 2;
	if (length === 126) {
		if (buf.length < 4) return undefined;
		length = buf.readUInt16BE(2);
		offset = 4;
	} else if (length === 127) {
		if (buf.length < 10) return undefined;
		length = Number(buf.readBigUInt64BE(2));
		offset = 10;
	}
	const mask = second & 0x80 ? buf.subarray(offset, offset + 4) : undefined;
	const start = offset + (mask ? 4 : 0);
	if (buf.length < start + length) return undefined;
	const payload = Buffer.from(buf.subarray(start, start + length));
	if (mask) for (const [i, byte] of payload.entries()) payload[i] = byte ^ mask.readUInt8(i % 4);
	return { opcode: first & 0x0f, fin: (first & 0x80) !== 0, payload, size: start + length };
}

/** 编成一帧完整的客户端文本帧（掩码键全 0，按协议合法，载荷不变）。 */
export function encodeClientText(text: string): Buffer {
	const payload = Buffer.from(text, "utf8");
	const n = payload.length;
	const header = n < 126 ? Buffer.alloc(2) : n < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
	header.writeUInt8(0x81, 0);
	if (n < 126) header.writeUInt8(0x80 | n, 1);
	else if (n < 65536) {
		header.writeUInt8(0x80 | 126, 1);
		header.writeUInt16BE(n, 2);
	} else {
		header.writeUInt8(0x80 | 127, 1);
		header.writeBigUInt64BE(BigInt(n), 2);
	}
	return Buffer.concat([header, Buffer.alloc(4), payload]);
}

/**
 * 客户端字节流 → 过闸后的字节流。`gate` 返回要转发的文本，返回 undefined 即丢弃该消息；
 * 超过上限时调用 `overflow`（调用方断开连接），不做部分转发。
 */
export function clientGate(
	forward: (bytes: Buffer) => void,
	gate: (text: string) => string | undefined,
	overflow: () => void,
): (chunk: Buffer) => void {
	let pending = Buffer.alloc(0);
	let parts: Buffer[] = [];
	let isText = false;
	return (chunk) => {
		pending = Buffer.concat([pending, chunk]);
		if (pending.length > MAX_MESSAGE_BYTES) return overflow();
		for (let frame = readFrame(pending); frame; frame = readFrame(pending)) {
			const raw = pending.subarray(0, frame.size);
			pending = pending.subarray(frame.size);
			if (frame.opcode >= 0x8) {
				forward(raw);
				continue;
			}
			if (frame.opcode !== 0) isText = frame.opcode === 1;
			parts.push(frame.payload);
			if (!frame.fin) continue;
			const out = isText ? gate(Buffer.concat(parts).toString("utf8")) : undefined;
			parts = [];
			if (out !== undefined) forward(encodeClientText(out));
		}
	};
}
