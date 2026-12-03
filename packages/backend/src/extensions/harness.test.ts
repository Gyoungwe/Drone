import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HostCredentialVault, normalizeWebdavOrigin } from "./credential-vault";
import {
	KNOWLEDGE_CREDENTIAL_BRAND,
	MEMORY_CONTEXT_BRAND,
	makeHarnessExtension,
	RESEARCH_CREDENTIAL_BRAND,
} from "./harness";
import { HostEventHub } from "./host-events";
import { MemoryReceiptLedger } from "./memory-receipts";
import type { PiCoreLibrary } from "./pi-core-library";
import { verifyRunDirectory } from "./sandbox-run-tool";
import { TaskAuthorizations } from "./task-authorization";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function project(): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "drone-harness-")));
	roots.push(root);
	mkdirSync(join(root, "out"), { recursive: true });
	return root;
}

/** In-memory bus with Pi's sync `emit` / `on` semantics. */
function bus() {
	const handlers = new Map<string, Set<(data: unknown) => void>>();
	return {
		emit: (channel: string, data: unknown) => {
			for (const handler of handlers.get(channel) ?? []) handler(data);
		},
		on: (channel: string, handler: (data: unknown) => void) => {
			const set = handlers.get(channel) ?? new Set();
			set.add(handler);
			handlers.set(channel, set);
			return () => set.delete(handler);
		},
	};
}

/** Start one harness extension for a fake session and return its bus. */
function session(
	deps: Parameters<typeof makeHarnessExtension>[0],
	kind: "main" | "bot",
	cwd: string,
	id = "s1",
) {
	const events = bus();
	const on = new Map<string, (event: unknown, ctx: unknown) => void>();
	const tools: string[] = [];
	const pi = {
		events,
		registerTool: (tool: { name: string }) => tools.push(tool.name),
		on: (event: string, handler: (event: unknown, ctx: unknown) => void) => on.set(event, handler),
	};
	(makeHarnessExtension(deps, kind) as { factory: (api: never) => void }).factory(pi as never);
	on.get("session_start")?.({}, { cwd, sessionManager: { getSessionId: () => id, getBranch: () => [] } });
	return { events, tools };
}

function ask(events: ReturnType<typeof bus>, topic: string, payload: Record<string, unknown>): unknown[] {
	const answers: unknown[] = [];
	events.emit(topic, Object.freeze({ v: 1, ...payload, reply: (value: unknown) => answers.push(value) }));
	return answers;
}

const answered = (events: ReturnType<typeof bus>, payload: Record<string, unknown>) =>
	Promise.all(ask(events, "pi-core:memory.context", payload));

describe("task authorization claims", () => {
	it("honours a claim only for roots the same session just confirmed, line by line", () => {
		const cwd = project();
		const auth = new TaskAuthorizations();
		const claim = { taskId: "t1", contractHash: "h", writeRoots: [join(cwd, "out")] };
		expect(auth.apply("s1", cwd, claim)).toEqual([]);
		auth.recordConfirmation("s1", `Authorize task\n- ${join(cwd, "out")}`, true);
		expect(auth.apply("s2", cwd, claim)).toEqual([]);
		expect(auth.apply("s1", cwd, { ...claim, writeRoots: ["/"] })).toEqual([]);
		expect(auth.apply("s1", cwd, claim)).toEqual([join(cwd, "out")]);
		expect(auth.writeRoots("s1")).toEqual([join(cwd, "out")]);
		// The confirmation is consumed: a new task needs a new dialog.
		expect(auth.apply("s1", cwd, { ...claim, taskId: "t2" })).toEqual([join(cwd, "out")]);
		expect(auth.writeRoots("s1")).toEqual([join(cwd, "out")]);
		expect(auth.apply("s1", cwd, null)).toEqual([]);
		expect(auth.writeRoots("s1")).toBeUndefined();
	});

	it("never grants a declined dialog, an expired one or a root outside the project", () => {
		const cwd = project();
		let now = 0;
		const auth = new TaskAuthorizations(() => now);
		auth.recordConfirmation("s1", `- ${join(cwd, "out")}`, false);
		expect(auth.apply("s1", cwd, { taskId: "t", contractHash: "h", writeRoots: [join(cwd, "out")] })).toEqual(
			[],
		);
		auth.recordConfirmation("s1", `- ${join(cwd, "out")}`, true);
		now = 60_000;
		expect(auth.apply("s1", cwd, { taskId: "t", contractHash: "h", writeRoots: [join(cwd, "out")] })).toEqual(
			[],
		);
		const other = project();
		auth.recordConfirmation("s1", `- ${other}`, true);
		expect(auth.apply("s1", cwd, { taskId: "t", contractHash: "h", writeRoots: [other] })).toEqual([]);
	});

	it("answers read checks only inside granted roots and only for its own session", () => {
		const cwd = project();
		const authorizations = new TaskAuthorizations();
		const hostEvents = new HostEventHub();
		const { events } = session({ authorizations, hostEvents }, "main", cwd);
		writeFileSync(join(cwd, "out", "task.md"), "x");
		const read = (sessionId: string) =>
			ask(events, "pi-core:task.read-check", { sessionId, cwd, path: join(cwd, "out", "task.md") });
		expect(read("s1")).toEqual([false]);
		authorizations.recordConfirmation("s1", `- ${join(cwd, "out")}`, true);
		events.emit("pi-core:task.authorized", {
			v: 1,
			sessionId: "s1",
			cwd: "/",
			authorization: { taskId: "t", contractHash: "h", writeRoots: [join(cwd, "out")] },
		});
		expect(read("s1")).toEqual([true]);
		expect(read("other")).toEqual([]);
	});
});

describe("credential and identity answers", () => {
	const keychain = () => ({
		isEncryptionAvailable: () => true,
		encryptString: (text: string) => Buffer.from(text).reverse(),
		decryptString: (data: Buffer) => Buffer.from(data).reverse().toString(),
	});

	it("answers WebDAV and Zotero once, branded, from the keychain vault", async () => {
		const dir = project();
		const credentials = new HostCredentialVault(join(dir, "vault.bin"), keychain);
		await credentials.saveWebdav("https://dav.example.org", "ana", "pw");
		await credentials.saveZotero({ apiKey: "k", libraryType: "user", libraryId: "1" });
		const { events } = session(
			{ credentials, authorizations: new TaskAuthorizations(), hostEvents: new HostEventHub() },
			"main",
			dir,
		);
		const [webdav] = ask(events, "pi-knowledge:credential", {
			kind: "webdav",
			endpoint: "https://dav.example.org",
		});
		expect(await webdav).toMatchObject({
			[KNOWLEDGE_CREDENTIAL_BRAND]: true,
			v: 1,
			username: "ana",
			password: "pw",
		});
		const [other] = ask(events, "pi-knowledge:credential", {
			kind: "webdav",
			endpoint: "https://other.example.org",
		});
		expect(await other).toBeNull();
		const [zotero] = ask(events, "pi-research:credential", { service: "zotero" });
		expect(await zotero).toMatchObject({
			[RESEARCH_CREDENTIAL_BRAND]: true,
			v: 1,
			apiKey: "k",
			libraryId: "1",
		});
	});

	it("keeps nothing without a usable keychain and rejects endpoints with paths or credentials", async () => {
		const vault = new HostCredentialVault(join(project(), "vault.bin"), () => undefined);
		await expect(vault.saveWebdav("https://dav.example.org", "a", "b")).rejects.toThrow(/keychain/);
		expect(await vault.zotero()).toBeNull();
		expect(() => normalizeWebdavOrigin("https://u:p@dav.example.org")).toThrow();
		expect(() => normalizeWebdavOrigin("https://dav.example.org/remote.php")).toThrow();
		expect(() => normalizeWebdavOrigin("http://dav.example.org")).toThrow();
		expect(normalizeWebdavOrigin("http://192.168.1.4:8080")).toBe("http://192.168.1.4:8080");
	});

	it("gives a bot child its own identity and a main session none", async () => {
		const cwd = project();
		const deps = {
			authorizations: new TaskAuthorizations(),
			hostEvents: new HostEventHub(),
			botIdentity: (id: string) => (id === "child" ? { botId: "reviewer" } : undefined),
		};
		const bot = session(deps, "bot", cwd, "child");
		expect(await answered(bot.events, { sessionId: "child", cwd })).toEqual([
			{ [MEMORY_CONTEXT_BRAND]: true, v: 1, author: "bot:reviewer" },
		]);
		expect(await answered(bot.events, { sessionId: "forged", cwd })).toEqual([]);
		const main = session(deps, "main", cwd, "child");
		expect(await answered(main.events, { sessionId: "child", cwd })).toEqual([]);
	});
});

describe("main session identity", () => {
	it("answers a main session as the main bot with its current default layer, only for that session", async () => {
		const cwd = project();
		let layer: "project" | "global" = "global";
		const deps = {
			authorizations: new TaskAuthorizations(),
			hostEvents: new HostEventHub(),
			mainIdentity: async () => ({ botId: "main", defaultLayer: layer }),
		};
		const main = session(deps, "main", cwd, "m1");
		expect(await answered(main.events, { sessionId: "m1", cwd })).toEqual([
			{ [MEMORY_CONTEXT_BRAND]: true, v: 1, author: "bot:main", defaultLayer: "global" },
		]);
		layer = "project";
		expect(await answered(main.events, { sessionId: "m1", cwd })).toEqual([
			{ [MEMORY_CONTEXT_BRAND]: true, v: 1, author: "bot:main", defaultLayer: "project" },
		]);
		expect(await answered(main.events, { sessionId: "other", cwd })).toEqual([]);
		// A bot child never takes the main identity.
		const bot = session(deps, "bot", cwd, "m1");
		expect(await answered(bot.events, { sessionId: "m1", cwd })).toEqual([]);
	});
});

describe("memory receipt ledger", () => {
	it("reads back both lines when two receipts arrive at once", async () => {
		const file = join(project(), "receipts.jsonl");
		const revisions = [1, 2].map((id) => ({ id, afterHash: `h${id}` }));
		const lib = { memoryHistory: () => ({ revisions }) } as unknown as PiCoreLibrary;
		const ledger = new MemoryReceiptLedger(file, { lib: async () => lib });
		const change = (id: number) => ({
			action: "save",
			layer: "global",
			file: `user_${id}.md`,
			revisionId: id,
			hash: `h${id}`,
			sessionId: "s",
		});
		const recorded = await Promise.all([1, 2].map((id) => ledger.record("s", "/p", change(id))));
		expect(recorded).toEqual([true, true]);
		expect(readFileSync(file, "utf8").trimEnd().split("\n")).toHaveLength(2);
	});
});

describe("host events and host tools", () => {
	it("publishes deep-frozen host facts with fresh ids to same-project sessions and flags foreign ids", () => {
		const cwd = project();
		const hostEvents = new HostEventHub();
		const deps = { authorizations: new TaskAuthorizations(), hostEvents };
		const { events } = session(deps, "main", cwd);
		const seen: { v: number; event: { id: string; projectId: string } }[] = [];
		events.on("pi-inquiry:host.compute", (data) => seen.push(data as never));
		hostEvents.publish("inquiry.compute", { id: "supplied", jobId: "j", projectId: cwd });
		hostEvents.publish("inquiry.compute", { jobId: "j", projectId: project() });
		expect(seen).toHaveLength(1);
		expect(seen[0]?.event.id).toMatch(/^drone:/);
		expect(Object.isFrozen(seen[0]?.event)).toBe(true);
		const entry = (id: string) => ({
			customType: "pi-inquiry.fact",
			data: { kind: "host-events", events: [{ topic: "pi-inquiry:host.compute", id }] },
		});
		expect(hostEvents.forgedIds([entry(seen[0]?.event.id ?? ""), entry("drone:forged")])).toEqual([
			"drone:forged",
		]);
	});

	it("registers host tools only in main sessions", () => {
		const cwd = project();
		const deps = {
			authorizations: new TaskAuthorizations(),
			hostEvents: new HostEventHub(),
			tools: [{ name: "compute_rerun" } as never],
		};
		expect(session(deps, "main", cwd).tools).toEqual(["compute_rerun"]);
		expect(session(deps, "bot", cwd).tools).toEqual([]);
	});

	it("keeps compute_sandbox_run inside the project's runs directory", async () => {
		const cwd = project();
		mkdirSync(join(cwd, "runs"));
		await expect(verifyRunDirectory(cwd, "runs/a/b")).resolves.toBe(join(cwd, "runs", "a", "b"));
		await expect(verifyRunDirectory(cwd, "runs/../out")).rejects.toThrow(/escapes/);
		await expect(verifyRunDirectory(cwd, "out/x")).rejects.toThrow(/under runs/);
		await expect(verifyRunDirectory(cwd, "runs/a,b")).rejects.toThrow(/comma/);
		await expect(verifyRunDirectory(cwd, 'runs/a"b')).rejects.toThrow(/quote/);
		const outside = project();
		symlinkSync(outside, join(cwd, "runs", "link"));
		await expect(verifyRunDirectory(cwd, "runs/link/x")).rejects.toThrow(/symbolic link/);
	});
});
