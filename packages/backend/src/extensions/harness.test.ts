import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SKILL_POLICY_CHANNEL } from "@gyoungwe/drone-harness";
import { afterEach, describe, expect, it } from "vitest";
import { localFileKeyProtector } from "../storage/host-signing-key";
import { HostCredentialVault, normalizeWebdavOrigin } from "./credential-vault";
import { KNOWLEDGE_CREDENTIAL_BRAND, makeHarnessExtension, RESEARCH_CREDENTIAL_BRAND } from "./harness";
import { HostEventHub } from "./host-events";
import { MemoryReceiptLedger } from "./memory-receipts";
import type { PiCoreLibrary } from "./pi-core-library";
import { verifyRunDirectory } from "./sandbox-run-tool";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function project(): string {
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "drone-harness-")));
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
		const { events } = session({ credentials, hostEvents: new HostEventHub() }, "main", dir);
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

	it("leaves pi-core:memory.context unanswered so @gyoungwe/pi-bots owns bot memory identity", async () => {
		const cwd = project();
		const deps = {
			hostEvents: new HostEventHub(),
		};
		const main = session(deps, "main", cwd, "m1");
		expect(await answered(main.events, { sessionId: "m1", cwd })).toEqual([]);
	});

	it("answers main bot skill exclusions only for the owning session", () => {
		const cwd = project();
		const main = session(
			{ hostEvents: new HostEventHub(), excludedSkillNames: ["disabled-skill"] },
			"main",
			cwd,
			"owner",
		);
		const otherSession = { v: 1, sessionId: "other", excludedSkills: [] as string[] };
		main.events.emit(SKILL_POLICY_CHANNEL, otherSession);
		expect(otherSession.excludedSkills).toEqual([]);
		const ownerSession = { v: 1, sessionId: "owner", excludedSkills: [] as string[] };
		main.events.emit(SKILL_POLICY_CHANNEL, ownerSession);
		expect(ownerSession.excludedSkills).toEqual(["disabled-skill"]);
	});
});

describe("local 0600 credential vault (T802)", () => {
	it("persists drone-host-credentials.json with 0700 parent dir, 0600 mode, and rejects malformed JSON", async () => {
		const dir = join(project(), "nested-agent");
		const file = join(dir, "drone-host-credentials.json");
		const vault = new HostCredentialVault(file, () => localFileKeyProtector);
		expect((await vault.status()).keychain).toBe(true);
		await vault.saveWebdav("https://dav.example.org", "ana", "pw");
		await vault.saveZotero({ apiKey: "k", libraryType: "user", libraryId: "42" });
		if (process.platform !== "win32") {
			expect(statSync(dir).mode & 0o777).toBe(0o700);
			expect(statSync(file).mode & 0o777).toBe(0o600);
		}
		expect(await vault.status()).toEqual({
			keychain: true,
			webdavOrigins: ["https://dav.example.org"],
			zotero: true,
		});
		expect(await vault.webdav("https://dav.example.org")).toEqual({
			origin: "https://dav.example.org",
			username: "ana",
			password: "pw",
		});
		expect(await vault.zotero()).toEqual({ apiKey: "k", libraryType: "user", libraryId: "42" });

		writeFileSync(file, "{corrupt json", "utf8");
		await expect(vault.read()).rejects.toThrow();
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
		const deps = { hostEvents };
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
		symlinkSync(outside, join(cwd, "runs", "link"), "junction");
		await expect(verifyRunDirectory(cwd, "runs/link/x")).rejects.toThrow(/symbolic link/);
	});
});
