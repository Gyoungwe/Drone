import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BOT_APPROVALS_FILE, type BotApprovalRecord } from "../src/bots/approvals";
import { confirmBotIfNeeded } from "../src/bots/dispatch";
import { BotRuntime } from "../src/bots/runtime";
import type { KeyProtector } from "../src/storage/host-signing-key";
import type { SubagentDefinition } from "../src/tools/subagent/agents";
import { testKeychain } from "./fixtures/test-keychain";

// T690: a confirmed (definition path, content digest) survives an app restart only through a record the
// host signed with its keychain-protected key. The disk record alone never skips the question.

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);

async function setup() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-bot-confirm-")));
	roots.push(root);
	const agentDir = join(root, "agent");
	const keychain = testKeychain();
	/** A new BotRuntime = a new app start (memory empty; same disk, same keychain). */
	const start = (protector: KeyProtector | null = keychain) =>
		new BotRuntime({
			agentDir: () => agentDir,
			keyProtector: () => protector ?? undefined,
			keyDir: () => join(root, "data"),
		});
	const path = join(agentDir, "agents", "helper.md");
	const agent = (digest: string) =>
		({
			name: "helper",
			description: "",
			tools: ["read"],
			systemPrompt: "",
			source: "user",
			path,
			bot: {
				id: "helper",
				approval: "pending",
				digest,
				state: "unapproved",
				issues: [],
				confirmedBefore: false,
			},
		}) as unknown as SubagentDefinition;
	const dispatch = async (bots: BotRuntime, digest: string, answer = true) => {
		const confirm = vi.fn(async () => answer);
		await confirmBotIfNeeded(agent(digest), { bots, gate: { confirm } });
		return confirm.mock.calls.length;
	};
	const recordFile = join(agentDir, "drone", BOT_APPROVALS_FILE);
	const record = async () => JSON.parse(await readFile(recordFile, "utf8")) as BotApprovalRecord;
	const rewrite = async (change: (value: BotApprovalRecord) => void) => {
		const value = await record();
		change(value);
		await writeFile(recordFile, JSON.stringify(value));
	};
	return { start, path, dispatch, record, rewrite, recordFile };
}

describe("bot first-dispatch confirmation across restarts", () => {
	it("asks once, then a valid signed record with the same digest skips the question after a restart", async () => {
		const { start, path, dispatch, record } = await setup();
		expect(await dispatch(start(), DIGEST_A)).toBe(1);
		expect((await record()).signatures?.[path]).toMatch(/^[0-9a-f]{64}$/);
		expect(await dispatch(start(), DIGEST_A)).toBe(0);
	});

	it("asks again when the content changed", async () => {
		const { start, dispatch } = await setup();
		await dispatch(start(), DIGEST_A);
		expect(await dispatch(start(), DIGEST_B)).toBe(1);
	});

	it("asks again when the digest on disk was rewritten to match new content", async () => {
		const { start, path, dispatch, rewrite } = await setup();
		await dispatch(start(), DIGEST_A);
		await rewrite((value) => {
			value.approved[path] = DIGEST_B;
		});
		expect(await dispatch(start(), DIGEST_B)).toBe(1);
	});

	it("asks again when the signature was changed", async () => {
		const { start, path, dispatch, rewrite } = await setup();
		await dispatch(start(), DIGEST_A);
		await rewrite((value) => {
			const signature = value.signatures?.[path] ?? "";
			if (value.signatures)
				value.signatures[path] = `${signature[0] === "0" ? "1" : "0"}${signature.slice(1)}`;
		});
		expect(await dispatch(start(), DIGEST_A)).toBe(1);
	});

	it("asks again when the signature was removed", async () => {
		const { start, path, dispatch, rewrite } = await setup();
		await dispatch(start(), DIGEST_A);
		await rewrite((value) => {
			delete value.signatures?.[path];
		});
		expect(await dispatch(start(), DIGEST_A)).toBe(1);
	});

	it("never lets an unsigned record written outside Drone skip the question", async () => {
		const { start, path, dispatch, recordFile } = await setup();
		await mkdir(join(recordFile, ".."), { recursive: true });
		await writeFile(recordFile, JSON.stringify({ v: 1, approved: { [path]: DIGEST_A } }));
		expect(await dispatch(start(), DIGEST_A)).toBe(1);
	});

	it("falls back to this run only when the keychain is unavailable", async () => {
		const { start, path, dispatch, record } = await setup();
		const noKeychain = start(null);
		expect(await dispatch(noKeychain, DIGEST_A)).toBe(1);
		expect(await dispatch(noKeychain, DIGEST_A)).toBe(0);
		expect((await record()).signatures?.[path]).toBeUndefined();
		expect(await dispatch(start(null), DIGEST_A)).toBe(1);
		// A signed record cannot be checked without the key either.
		await dispatch(start(), DIGEST_A);
		expect(await dispatch(start(null), DIGEST_A)).toBe(1);
	});

	it("does not remember a refusal", async () => {
		const { start, dispatch } = await setup();
		await expect(dispatch(start(), DIGEST_A, false)).rejects.toThrow("bot-needs-approval");
		expect(await dispatch(start(), DIGEST_A)).toBe(1);
	});
});
