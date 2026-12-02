// 开发态 Tencil 转发口（T709）：夹在 overlay 与 Tencil daemon 之间，只监听 127.0.0.1 并校验 Host/Origin，
// 拒绝跨站网页与 DNS 重绑定；overlay 发往 daemon 的每条消息先过硬闸（tencil-gate.ts），会启动 agent 的默认拦下。
// daemon 侧默认以 `--runtime-mode approval-required` 只读启动（见 docs/tencil-dev.md），双重保证不改仓库代码。
import { mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, request, type Server } from "node:http";
import { connect } from "node:net";
import { gateClientMessage } from "./tencil-gate";
import { clientGate } from "./tencil-ws";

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
	/** DRONE_TENCIL_ALLOW_SEND=1：把 drafts.send、thread.reply 转给 daemon（默认硬闸拦下）。 */
	allowSend?: boolean;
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
		// 客户端 → daemon 不直接 pipe：每条消息先过硬闸（tencil-gate.ts），会启动 agent 的一律不转发。
		const gate = clientGate(
			(bytes) => upstream.write(bytes),
			(text) => gateClientMessage(opts.dir, text, opts.warn, opts.allowSend),
			() => {
				opts.warn("[tencil-tap] overlay 消息超过上限，断开连接");
				socket.destroy();
				upstream.destroy();
			},
		);
		upstream.write(upstreamHead(req, opts.daemonPort));
		gate(head);
		socket.on("data", (chunk: Buffer) => gate(chunk));
		socket.on("end", () => upstream.end());
		upstream.on("error", () => socket.destroy());
		socket.on("error", () => upstream.destroy());
		upstream.pipe(socket);
	});
	server.listen(opts.tapPort, "127.0.0.1");
	return server;
}
