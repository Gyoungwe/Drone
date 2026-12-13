import { randomBytes } from "node:crypto";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseCliArgs } from "./cli";
import { mapAskRequest, mapPermissionRequest } from "./events-bridge";
import { assertSecureNodeRuntime, sanitizeErrorMessage } from "./hardening";
import { encodeFrame, NdjsonFrameDecoder, parseClientFrame } from "./protocol";
import { createNshRouter } from "./router";
import { NshPipeServer } from "./transport";
import { NshHostError } from "./types";

const token = randomBytes(32).toString("hex");
const hello = encodeFrame({ type: "hello", protocolVersion: 1 });
function server() {
	return new NshPipeServer({
		onInvoke: async (method, args) => {
			if (method === "fail") throw new NshHostError("REJECTED", `token=${token} api_key=private`);
			return args;
		},
	});
}
function pair(host: NshPipeServer) {
	const input = new PassThrough(),
		output = new PassThrough();
	const lines = createInterface({ input: output })[Symbol.asyncIterator]();
	host.attachStdio(input, output);
	return { input, next: async () => JSON.parse((await lines.next()).value ?? "") };
}
it("allows only the installed preload and entry", () => {
	const preload = new URL("../../../../node_modules/jiti/lib/jiti-register.mjs", import.meta.url);
	const execArgv = ["--disable-sigusr1", "--import", preload.href];
	const entry = fileURLToPath(new URL("./cli.ts", import.meta.url));
	const check = (args: string[], env: NodeJS.ProcessEnv = {}, main = entry) =>
		assertSecureNodeRuntime({ env, execArgv: args, entry: main });
	check(execArgv);
	const native = [...execArgv.slice(0, 2), fileURLToPath(preload)];
	if (process.platform === "win32") expect(() => check(native)).toThrow();
	else check(native);
	expect(() => check([...execArgv.slice(0, 2), `${preload.href}?other`])).toThrow();
	expect(() => check(execArgv, { NODE_OPTIONS: "--require foo" })).toThrow();
	expect(() => check(execArgv, {}, entry + ".other")).toThrow();
	for (const flag of [
		"--inspect",
		"--inspect_brk=9000",
		"-r",
		"--require=fixture",
		"--env-file",
		"--env_file=x",
		"--env-file-if-exists=x",
		"--env_file_if_exists",
		"--trace-warnings",
	])
		expect(() => check([...execArgv, flag])).toThrow();
	for (const args of [[], execArgv.slice(1), [...execArgv.slice(0, 2), "jiti/register"]])
		expect(() => check(args)).toThrow();
	expect(() => parseCliArgs(["--socket", "/tmp/example"])).toThrow();
});
it("counts the newline and UTF-8 bytes against 8 MiB", () => {
	const frame = { type: "error" as const, code: "E", error: "汉" };
	frame.error += "x".repeat(8 * 1024 * 1024 - Buffer.byteLength(encodeFrame(frame)));
	expect(Buffer.byteLength(encodeFrame(frame))).toBe(8 * 1024 * 1024);
	expect(() => encodeFrame({ ...frame, error: frame.error + "x" })).toThrow();
});
it("rejects malformed UTF-8 and keeps oversized events out of replay", () => {
	expect(() => new NdjsonFrameDecoder().push(Buffer.from([0xff, 10]))).toThrow();
	const host = new NshPipeServer({ maxFrameBytes: 100, onInvoke: async () => null });
	expect(() =>
		host.emitEvent({
			type: "stream_delta",
			sessionId: "s",
			messageId: "m",
			done: false,
			delta: "x".repeat(90),
		}),
	).toThrow();
	expect(host.currentSeq()).toBe(0);
});
it("bounds fragmented frames before parsing", () => {
	const line = Buffer.from("汉字\r\n");
	const decoder = new NdjsonFrameDecoder(line.length);
	expect([...line].flatMap((byte) => decoder.push(Buffer.from([byte])))).toEqual(["汉字"]);
	const d = new NdjsonFrameDecoder(8);
	d.push("12345");
	expect(() => d.push("6789")).toThrow();
	expect(() => encodeFrame({ type: "hello", protocolVersion: 1 }, 8)).toThrow();
});
it("closes the stream if a request precedes hello", async () => {
	const host = server();
	const p = pair(host);
	p.input.write(encodeFrame({ type: "invoke", method: "settings.get", id: "x", args: [] }) + hello);
	expect(await p.next()).toMatchObject({ code: "BAD_FRAME" });
	await expect(host.callHost("os.resolveProxy")).rejects.toMatchObject({ code: "HOST_UNAVAILABLE" });
	await host.close();
});
it("rejects bad versions, redacts failures and binds reverse calls to one peer", async () => {
	const host = server();
	const bad = pair(host);
	bad.input.write(JSON.stringify({ type: "hello", protocolVersion: 2 }) + "\n");
	expect(await bad.next()).toMatchObject({ type: "error", code: "BAD_FRAME" });
	await expect(host.callHost("os.resolveProxy")).rejects.toMatchObject({ code: "HOST_UNAVAILABLE" });
	const a = pair(host),
		b = pair(host);
	for (const p of [a, b]) {
		p.input.write(hello);
		expect(await p.next()).toMatchObject({ type: "welcome", protocolVersion: 1 });
	}
	a.input.write(hello);
	expect(await a.next()).toMatchObject({ code: "BAD_FRAME" });
	a.input.write(encodeFrame({ type: "invoke", id: "1", method: "fail", args: [] }));
	const error = await a.next();
	expect(error.error).toContain("[REDACTED]");
	expect(error.error).not.toContain(token);
	expect(error.error).not.toContain("private");
	const pending = host.callHost("os.resolveProxy");
	const call = await a.next();
	expect(call.type).toBe("host_call");
	for (const [p, data] of [
		[b, "wrong"],
		[a, "ok"],
	] as const)
		p.input.write(encodeFrame({ type: "host_call_result", id: call.id, ok: true, data }));
	expect(await pending).toBe("ok");
	await host.close();
});
it("replays only the retained window after reconnect", async () => {
	const host = server();
	const first = pair(host);
	first.input.write(hello);
	await first.next();
	host.emitEvent({ type: "connection_state", state: "connected" });
	expect((await first.next()).seq).toBe(1);
	first.input.end();
	for (let i = 0; i < 513; i++) host.emitEvent({ type: "connection_state", state: "connected" });
	const second = pair(host);
	second.input.write(encodeFrame({ type: "hello", protocolVersion: 1, lastSeq: 1 }));
	expect((await second.next()).currentSeq).toBe(514);
	for (let seq = 3; seq <= 514; seq++) expect((await second.next()).seq).toBe(seq);
	await host.close();
});
describe("private paths", () => {
	let root: string;
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "nsh-"));
	});
	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});
	it("rejects traversal, dangling links and unregistered methods", async () => {
		const router = createNshRouter({
			backend: {},
			defaultCwd: root,
			workspaceRoots: new Set([root]),
			agentDir: join(root, "agent"),
			emitEvent: () => undefined,
		});
		await expect(router.invoke("constructor", [])).rejects.toMatchObject({ code: "METHOD_NOT_FOUND" });
		const file = join(root, "a");
		await router.invoke("workspace.writeFile", [file, "before"]);
		expect(await router.invoke("workspace.readFile", [file])).toBe("before");
		await symlink(tmpdir(), join(root, "out"));
		await symlink(join(root, "out", `missing-${token}`), join(root, "dangling"));
		for (const path of ["../bad", join(root, "out", "bad"), join(root, "dangling")]) {
			await expect(router.invoke("workspace.diff", [path, "after"])).rejects.toThrow();
		}
	});
});
it("closes idle handshakes and unanswered shell calls", async () => {
	const host = new NshPipeServer({ onInvoke: async () => null, helloTimeoutMs: 15 });
	const idle = pair(host);
	expect(await idle.next()).toMatchObject({ code: "HELLO_TIMEOUT" });
	const client = pair(host);
	client.input.write(hello);
	await client.next();
	await expect(host.callHost("os.resolveProxy", [], 15)).rejects.toMatchObject({ code: "HOST_CALL_TIMEOUT" });
	await host.close();
});
it("replays strictly after lastSeq and rejects malformed calls", async () => {
	const host = server();
	for (let i = 0; i < 5; i++) host.emitEvent({ type: "access_mode", mode: "readonly" });
	const client = pair(host);
	client.input.write(encodeFrame({ type: "hello", protocolVersion: 1, lastSeq: 4 }));
	expect((await client.next()).currentSeq).toBe(5);
	expect((await client.next()).seq).toBe(5);
	client.input.write('{"type":"invoke"}\n');
	expect((await client.next()).code).toBe("BAD_FRAME");
	await host.close();
});
it("rejects malformed handshake metadata and excessive arguments", () => {
	expect(() => parseClientFrame('{"type":"hello","protocolVersion":1,"clientInfo":{"name":1}}')).toThrow();
	expect(() =>
		parseClientFrame(JSON.stringify({ type: "invoke", id: "a", method: "x", args: Array(17).fill(0) })),
	).toThrow();
	expect(sanitizeErrorMessage('{"apiKey":"private"} Authorization: Bearer private')).not.toContain("private");
});
it("maps the native ask and command approval fields", () => {
	expect(
		mapAskRequest({
			id: "ask",
			sessionId: "s",
			toolCallId: "t",
			questions: [
				{
					id: "q",
					type: "multi",
					required: true,
					label: "Q",
					prompt: "Pick",
					options: [{ value: "a", label: "A" }],
				},
			],
		}),
	).toMatchObject({
		requestId: "ask",
		questions: [{ id: "q", multiSelect: true, options: ["A"], prompt: "Pick" }],
	});
	expect(
		mapPermissionRequest({
			id: "approval",
			sessionId: "s",
			title: "Run",
			message: "Details",
			kind: "command",
		}),
	).toMatchObject({ requestId: "approval", risk: "high", notes: "Details" });
});
it("maps missing bundled @gyoungwe/pi-* package errors to SERVICE_UNAVAILABLE (P2-1)", async () => {
	const host = new NshPipeServer({
		onInvoke: async (method) => {
			if (method === "kb") throw new Error("pi-knowledge is not installed");
			if (method === "esm")
				throw new Error("Cannot find package '@gyoungwe/pi-bots' imported from /tmp/secret/path/index.js");
			throw new Error("unexpected internal failure");
		},
	});
	const client = pair(host);
	client.input.write(hello);
	await client.next();

	client.input.write(encodeFrame({ type: "invoke", id: "1", method: "kb", args: [] }));
	expect(await client.next()).toMatchObject({
		type: "result",
		id: "1",
		ok: false,
		code: "SERVICE_UNAVAILABLE",
		error: "Bundled extension @gyoungwe/pi-knowledge is not installed",
	});

	client.input.write(encodeFrame({ type: "invoke", id: "2", method: "esm", args: [] }));
	const esmRes = await client.next();
	expect(esmRes).toMatchObject({
		type: "result",
		id: "2",
		ok: false,
		code: "SERVICE_UNAVAILABLE",
		error: "Bundled extension @gyoungwe/pi-bots is not installed",
	});
	expect(String(esmRes.error)).not.toContain("/tmp/secret");

	client.input.write(encodeFrame({ type: "invoke", id: "3", method: "other", args: [] }));
	expect(await client.next()).toMatchObject({
		type: "result",
		id: "3",
		ok: false,
		code: "INTERNAL_ERROR",
		error: "Backend operation failed",
	});
	await host.close();
});
