// 开发态 Tencil 接入（T709）：仅 `electron-vite dev` 且 DRONE_TENCIL=1 时加载，构建与默认开发态不经过这里的任何代码。
// Tencil 的 overlay 经本机转发口（默认 4748，见 tencil-tap.ts）连 daemon（默认 4747）；渲染端 CSP 只在这条开发链路里放行转发口，
// 生产 CSP 与 index.html 原文不变。用法见 docs/tencil-dev.md。
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { UserConfig } from "electron-vite";
import type { Plugin, PluginOption } from "vite";
import { startMarkTap } from "./tencil-tap";

const INLINE_SCRIPT = /<script>([\s\S]*?)<\/script>/g;
const CSP_META = /(http-equiv="Content-Security-Policy"\s+content=")([^"]*)(")/;

const DAEMON_HOSTS = ["localhost", "127.0.0.1"];

function daemonOrigins(scheme: "http" | "ws", port: number): string[] {
	return DAEMON_HOSTS.map((host) => `${scheme}://${host}:${port}`);
}

/** 在 CSP 的某条指令后追加来源；指令缺省时以 'self' 起头补上（等价于原先回落到 default-src 'self'）。 */
function extendDirective(csp: string, name: string, sources: string[]): string {
	const directives = csp.split(";").map((part) => part.trim());
	const index = directives.findIndex((part) => part.split(/\s+/)[0] === name);
	if (index === -1) return [...directives, [name, "'self'", ...sources].join(" ")].join("; ");
	directives[index] = [directives[index], ...sources].join(" ");
	return directives.join("; ");
}

/** 放行 Tencil daemon 与它注入的内联加载脚本（按内容哈希，不开 'unsafe-inline'）。 */
export function tencilDevCsp(html: string, port: number): string {
	const hashes = [...html.matchAll(INLINE_SCRIPT)]
		.map((match) => match[1] ?? "")
		.filter((body) => body.includes("tencil.js"))
		.map((body) => `'sha256-${createHash("sha256").update(body).digest("base64")}'`);
	const http = daemonOrigins("http", port);
	return html.replace(CSP_META, (_all, head: string, csp: string, tail: string) => {
		let next = extendDirective(csp, "script-src", [...http, ...hashes]);
		next = extendDirective(next, "connect-src", [...http, ...daemonOrigins("ws", port)]);
		next = extendDirective(next, "img-src", http);
		return `${head}${next}${tail}`;
	});
}

function parsePort(raw: string | undefined, fallback: number, name: string): number {
	if (raw === undefined || raw === "") return fallback;
	const port = Number(raw);
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid ${name} port: ${raw}`);
	return port;
}

/** 只在 dev 服务器里：改写 CSP，并起标记转发口（overlay → 转发口 → daemon），随 dev 服务器关闭。 */
function devPlugin(ports: { tap: number; daemon: number }, marksDir: string): Plugin {
	return {
		name: "drone-tencil-dev",
		apply: "serve",
		transformIndexHtml: { order: "post", handler: (html) => tencilDevCsp(html, ports.tap) },
		configureServer(server) {
			const warn = (msg: string) => server.config.logger.warn(msg);
			const devPort = () => {
				const addr = server.httpServer?.address();
				return typeof addr === "object" && addr ? addr.port : (server.config.server.port ?? 5173);
			};
			const allowSend = process.env.DRONE_TENCIL_ALLOW_SEND === "1";
			const tap = startMarkTap({
				tapPort: ports.tap,
				daemonPort: ports.daemon,
				dir: marksDir,
				warn,
				devPort,
				allowSend,
			});
			server.httpServer?.once("close", () => tap.close());
			server.config.logger.info(`[tencil] 标记写入 ${marksDir}/marks.jsonl（daemon 端口 ${ports.daemon}）`);
			if (allowSend) server.config.logger.warn("[tencil] DRONE_TENCIL_ALLOW_SEND=1：Send/回复会转给 agent");
		},
	};
}

/** 开关关闭或非 serve 时原样返回 config，且不加载 `tencil` 模块；否则在 renderer 插件末尾追加 Tencil 与开发态插件。 */
export async function withTencilDev(config: UserConfig, command: "build" | "serve"): Promise<UserConfig> {
	if (command !== "serve" || process.env.DRONE_TENCIL !== "1") return config;
	const ports = {
		daemon: parsePort(process.env.TENCIL_PORT, 4747, "TENCIL_PORT"),
		tap: parsePort(process.env.DRONE_TENCIL_TAP_PORT, 4748, "DRONE_TENCIL_TAP_PORT"),
	};
	if (ports.tap === ports.daemon) throw new Error("Tencil tap port and daemon port must differ");
	const { default: tencil } = await import("tencil/vite");
	const marksDir = resolve(process.env.DRONE_TENCIL_MARKS ?? "../../.local/ui-feedback/tencil-marks");
	const plugins: PluginOption[] = [
		...(config.renderer?.plugins ?? []),
		// tencil 用结构化子集声明 Vite 插件（vite 是它的可选 peer），transform 的 map 类型为 unknown。
		// overlay 指向转发口而非 daemon，标记才能被旁路记录。
		tencil({ port: ports.tap }) as Plugin,
		devPlugin(ports, marksDir),
	];
	return { ...config, renderer: { ...config.renderer, plugins } };
}
