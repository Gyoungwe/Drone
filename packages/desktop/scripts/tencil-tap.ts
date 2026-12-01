// 开发态 Tencil 转发口（T709）：夹在 overlay 与 Tencil daemon 之间，只监听 127.0.0.1 并校验 Host/Origin，
// 拒绝跨站网页与 DNS 重绑定；旁路读出客户端文本消息交给 tencil-marks.ts 记录。
// daemon 侧以 `--runtime-mode approval-required` 只读启动（见 docs/tencil-dev.md），不改仓库代码。
import { mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, request, type Server } from "node:http";
import { connect } from "node:net";
import { recordMark } from "./tencil-marks";

const MAX_TAP_BYTES = 24 * 1024 * 1024;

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

/** 把客户端字节流拼成完整文本消息；控制帧与二进制消息略过。 */
function textMessages(onText: (text: string) => void): (chunk: Buffer) => void {
	let pending = Buffer.alloc(0);
	let parts: Buffer[] = [];
	let isText = false;
	return (chunk) => {
		pending = Buffer.concat([pending, chunk]);
		if (pending.length > MAX_TAP_BYTES) {
			pending = Buffer.alloc(0);
			parts = [];
			return;
		}
		for (let frame = readFrame(pending); frame; frame = readFrame(pending)) {
			pending = pending.subarray(frame.size);
			if (frame.opcode >= 0x8) continue;
			if (frame.opcode !== 0) isText = frame.opcode === 1;
			parts.push(frame.payload);
			if (!frame.fin) continue;
			if (isText) onText(Buffer.concat(parts).toString("utf8"));
			parts = [];
		}
	};
}

function isAllowedOrigin(origin: string | undefined, devPort: number): boolean {
	return origin === `http://localhost:${devPort}` || origin === `http://127.0.0.1:${devPort}`;
}

function boundPort(server: Server, fallback: number): number {
	const addr = server.address();
	return typeof addr === "object" && addr ? addr.port : fallback;
}

function isLoopbackHost(host: string | undefined, port: number): boolean {
	return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

function upstreamHead(req: IncomingMessage, daemonPort: number): string {
	const lines = [`${req.method} ${req.url} HTTP/1.1`];
	for (const [name, value] of Object.entries(req.headers)) {
		// 去掉压缩扩展，保证旁路读到的是明文帧。
		if (name === "sec-websocket-extensions" || value === undefined) continue;
		lines.push(`${name}: ${name === "host" ? `127.0.0.1:${daemonPort}` : String(value)}`);
	}
	return `${lines.join("\r\n")}\r\n\r\n`;
}

/** 在 127.0.0.1:tapPort 起转发口；只放行本机开发源，返回的 Server 由调用方在 dev 服务器关闭时关掉。 */
export function startMarkTap(opts: {
	tapPort: number;
	daemonPort: number;
	dir: string;
	warn: (msg: string) => void;
	devPort?: () => number;
}): Server {
	mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
	const allowedDevPort = () => opts.devPort?.() ?? 5173;
	const server = createServer((req, res) => {
		const method = req.method ?? "GET";
		const origin = req.headers.origin;
		const needOrigin = origin !== undefined || (method !== "GET" && method !== "HEAD");
		if (
			!isLoopbackHost(req.headers.host, boundPort(server, opts.tapPort)) ||
			(needOrigin && !isAllowedOrigin(origin, allowedDevPort()))
		)
			return void res.writeHead(403).end("Forbidden");
		const headers = { ...req.headers, host: `127.0.0.1:${opts.daemonPort}` };
		const upstream = request(
			{ host: "127.0.0.1", port: opts.daemonPort, path: req.url, method, headers },
			(reply) => {
				res.writeHead(reply.statusCode ?? 502, reply.headers);
				reply.pipe(res);
			},
		);
		upstream.on("error", (error) => {
			if (!res.headersSent) res.writeHead(502);
			res.end(`Tencil daemon 未启动：${error.message}`);
		});
		req.pipe(upstream);
	});
	server.on("upgrade", (req: IncomingMessage, socket, head: Buffer) => {
		if (
			!isLoopbackHost(req.headers.host, boundPort(server, opts.tapPort)) ||
			!isAllowedOrigin(req.headers.origin, allowedDevPort())
		)
			return void socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
		const upstream = connect(opts.daemonPort, "127.0.0.1");
		const tap = textMessages((text) => recordMark(opts.dir, text, opts.warn));
		upstream.write(upstreamHead(req, opts.daemonPort));
		upstream.write(head);
		tap(head);
		socket.on("data", (chunk: Buffer) => tap(chunk));
		upstream.on("error", () => socket.destroy());
		socket.on("error", () => upstream.destroy());
		socket.pipe(upstream);
		upstream.pipe(socket);
	});
	server.listen(opts.tapPort, "127.0.0.1");
	return server;
}
