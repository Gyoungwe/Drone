import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mapAskRequest, mapPermissionRequest } from "./events-bridge";
import { assertSecureNodeRuntime, consumePipeToken, sanitizeErrorMessage } from "./hardening";
import { encodeFrame, NdjsonFrameDecoder, parseClientFrame } from "./protocol";
import { createNshRouter } from "./router";
import { NshPipeServer } from "./transport";

const token = randomBytes(32).toString("hex");
const hello = encodeFrame({ type: "hello", token });
function server() {
	return new NshPipeServer({
		token,
		onInvoke: async (method, args) => {
			if (method === "fail") throw Error(`${token} api_key=private`);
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
it("consumes secrets and rejects injected runtime flags", () => {
	const env: NodeJS.ProcessEnv = { DRONE_NSH_PIPE_TOKEN: token };
	expect(consumePipeToken(env)).toBe(token);
	expect(env.DRONE_NSH_PIPE_TOKEN).toBeUndefined();
	expect(() => assertSecureNodeRuntime({ env: { NODE_OPTIONS: "--require foo" } })).toThrow();
	for (const flag of ["--inspect", "--inspect-brk=9000", "--inspect_brk=9000", "-r", "--require=fixture"])
		expect(() => assertSecureNodeRuntime({ env, execArgv: [flag] })).toThrow();
	expect(() => consumePipeToken({ DRONE_NSH_PIPE_TOKEN: "a".repeat(32) })).toThrow();
});
it("rejects malformed UTF-8 and keeps oversized events out of replay", () => {
	expect(() => new NdjsonFrameDecoder().push(Buffer.from([0xff, 10]))).toThrow();
	const host = new NshPipeServer({ token, maxFrameBytes: 100, onInvoke: async () => null });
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
	expect(() => encodeFrame({ type: "hello", token }, 8)).toThrow();
});
it("rejects bad tokens, redacts failures and binds reverse calls to one peer", async () => {
	const host = server();
	const bad = pair(host);
	bad.input.write(encodeFrame({ type: "hello", token: "x" }));
	expect(await bad.next()).toEqual({ type: "error", code: "UNAUTHORIZED", error: "Invalid pipe token" });
	await expect(host.callHost("os.resolveProxy")).rejects.toMatchObject({ code: "HOST_UNAVAILABLE" });
	const a = pair(host),
		b = pair(host);
	for (const p of [a, b]) {
		p.input.write(hello);
		expect(await p.next()).toMatchObject({ type: "welcome", protocolVersion: 1 });
	}
	a.input.write(encodeFrame({ type: "invoke", id: "1", method: "fail", args: [] }));
	const error = await a.next();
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
	second.input.write(encodeFrame({ type: "hello", token, lastSeq: 1 }));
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
	it("does not unlink a pre-existing file", async () => {
		const host = server(),
			path = join(root, "busy");
		await writeFile(path, "safe");
		try {
			await expect(host.listenUnixSocket(path)).rejects.toThrow();
			expect(await readFile(path, "utf8")).toBe("safe");
		} finally {
			await host.close();
		}
	});
	it("releases a socket even when shutdown races startup", async () => {
		const host = server(),
			path = join(root, "starting");
		await Promise.all([host.listenUnixSocket(path), host.close()]);
		await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
	});
	it("exchanges frames on a private socket and releases it", async () => {
		const host = server(),
			path = join(root, "pipe");
		const starting = host.listenUnixSocket(path);
		try {
			await expect(host.listenUnixSocket(path)).rejects.toMatchObject({ code: "ALREADY_LISTENING" });
			await starting;
			await expect(server().listenUnixSocket(path)).rejects.toMatchObject({ code: "EADDRINUSE" });
			expect((await stat(path)).mode & 0o777).toBe(0o600);
			const client = connect(path);
			const lines = createInterface({ input: client })[Symbol.asyncIterator]();
			client.write(hello + encodeFrame({ type: "invoke", method: "echo", args: ["汉字"], id: "x" }));
			expect(JSON.parse((await lines.next()).value ?? "").type).toBe("welcome");
			expect(JSON.parse((await lines.next()).value ?? "")).toEqual({
				type: "result",
				id: "x",
				ok: true,
				data: ["汉字"],
			});
			client.end();
			await once(client, "close");
		} finally {
			await starting;
			await host.close();
		}
		await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
		expect(() => pair(host)).toThrow();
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
	const host = new NshPipeServer({ token, onInvoke: async () => null, helloTimeoutMs: 15 });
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
	client.input.write(encodeFrame({ type: "hello", token, lastSeq: 4 }));
	expect((await client.next()).currentSeq).toBe(5);
	expect((await client.next()).seq).toBe(5);
	client.input.write('{"type":"invoke"}\n');
	expect((await client.next()).code).toBe("BAD_FRAME");
	await host.close();
});
it("rejects malformed handshake metadata and excessive arguments", () => {
	expect(() => parseClientFrame('{"type":"hello","token":"x","clientInfo":{"name":1}}')).toThrow();
	expect(() =>
		parseClientFrame(JSON.stringify({ type: "invoke", id: "a", method: "x", args: Array(17).fill(0) })),
	).toThrow();
	expect(() => consumePipeToken({ DRONE_NSH_PIPE_TOKEN: "weak" })).toThrow();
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
