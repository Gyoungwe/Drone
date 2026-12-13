import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
	ToolCallEvent,
	ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { makePermissionGateExtensions } from "./host-gate";

type ToolCallHandler = ExtensionHandler<ToolCallEvent, ToolCallEventResult>;

function createGateRunner(agentDir: string, options: { projectRoot?: string; cwd?: string }) {
	const confirms: Array<{ title: string; message: string }> = [];
	const { gate } = makePermissionGateExtensions(agentDir, {
		projectRoot: options.projectRoot,
		confirm: async (title, message) => {
			confirms.push({ title, message });
			return false;
		},
	});
	let handler: ToolCallHandler | undefined;
	const pi = {
		on: (name: string, fn: ToolCallHandler) => {
			if (name === "tool_call") handler = fn;
		},
	};
	if (typeof gate === "function" || !("factory" in gate)) {
		throw new Error("Expected named inline extension");
	}
	gate.factory(pi as unknown as ExtensionAPI);
	if (!handler) throw new Error("Expected tool_call handler");
	const ctx = { cwd: options.cwd ?? homedir() } as unknown as ExtensionContext;
	return {
		confirms,
		run: (toolName: string, input: unknown) =>
			handler?.(
				{
					type: "tool_call",
					toolCallId: "tc-1",
					toolName,
					input,
				} as unknown as ToolCallEvent,
				ctx,
			),
	};
}

it("does not apply /tmp rm exemption when session projectRoot is in /tmp but local direct_job cwd is outside /tmp", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "host-gate-agent-"));
	const tmpProject = mkdtempSync(join(tmpdir(), "host-gate-tmp-proj-"));
	const nonTmpCwd = homedir();
	mkdirSync(join(agentDir, "drone"), { recursive: true });
	writeFileSync(
		join(agentDir, "drone", "permissions.json"),
		JSON.stringify({ rules: { bash: { "*": "allow", "rm *": "ask" } } }),
	);
	try {
		const runner = createGateRunner(agentDir, { projectRoot: tmpProject, cwd: tmpProject });
		const result = await runner.run("direct_job", {
			action: "submit",
			host: "local",
			root: nonTmpCwd,
			cwd: nonTmpCwd,
			command: "rm ./nonexistent-fixture-file",
		});
		expect(result).toMatchObject({ block: true });
		expect(runner.confirms.length).toBe(1);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
		rmSync(tmpProject, { recursive: true, force: true });
	}
});

it("does not apply /tmp rm exemption when local direct_job cwd is a symlink inside /tmp pointing outside /tmp", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "host-gate-sym-agent-"));
	const tmpProject = mkdtempSync(join(tmpdir(), "host-gate-sym-proj-"));
	const escapeLink = join(tmpProject, "escape-to-home");
	mkdirSync(join(agentDir, "drone"), { recursive: true });
	writeFileSync(
		join(agentDir, "drone", "permissions.json"),
		JSON.stringify({ rules: { bash: { "*": "allow", "rm *": "ask" } } }),
	);
	symlinkSync(homedir(), escapeLink);
	try {
		const runner = createGateRunner(agentDir, { projectRoot: tmpProject, cwd: tmpProject });
		const result = await runner.run("direct_job", {
			action: "submit",
			host: "local",
			root: "/",
			cwd: escapeLink,
			command: "rm ./nonexistent-fixture-file",
		});
		expect(result).toMatchObject({ block: true });
		expect(runner.confirms.length).toBe(1);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
		rmSync(tmpProject, { recursive: true, force: true });
	}
});

it("does not reuse project A remembered bash allowlist when local direct_job targets cwd in project B", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "host-gate-ws-agent-"));
	const base = mkdtempSync(join(tmpdir(), "host-gate-ws-"));
	const projA = join(base, "proj-a");
	const projB = join(base, "proj-b");
	mkdirSync(join(agentDir, "drone"), { recursive: true });
	mkdirSync(projA, { recursive: true });
	mkdirSync(projB, { recursive: true });
	writeFileSync(
		join(agentDir, "drone", "workspaces.json"),
		JSON.stringify({ projects: { [projA]: { allowed: ["bash: git push*"] } } }),
	);
	try {
		const runner = createGateRunner(agentDir, { projectRoot: projA, cwd: projA });
		const result = await runner.run("direct_job", {
			action: "submit",
			host: "local",
			root: projB,
			cwd: projB,
			command: "git push origin main",
		});
		expect(result).toMatchObject({ block: true });
		expect(runner.confirms.length).toBe(1);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
		rmSync(base, { recursive: true, force: true });
	}
});

it("handles missing or malformed input without throwing synchronously", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "host-gate-null-agent-"));
	mkdirSync(join(agentDir, "drone"), { recursive: true });
	try {
		const runner = createGateRunner(agentDir, { cwd: homedir() });
		await expect(runner.run("direct_job", undefined)).resolves.toBeUndefined();
		await expect(
			runner.run("direct_job", { action: "submit", host: "local", command: undefined }),
		).resolves.toBeUndefined();
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it("still enforces per-call projectRoot isolation after an earlier tool call warms the harness gate", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "host-gate-warm-agent-"));
	const base = mkdtempSync(join(tmpdir(), "host-gate-warm-"));
	const projA = join(base, "proj");
	const projSibling = join(base, "proj-evil");
	const escapeLink = join(projA, "escape-to-home");
	mkdirSync(join(agentDir, "drone"), { recursive: true });
	mkdirSync(projA, { recursive: true });
	mkdirSync(projSibling, { recursive: true });
	symlinkSync(homedir(), escapeLink);
	writeFileSync(
		join(agentDir, "drone", "permissions.json"),
		JSON.stringify({ rules: { read: "allow", bash: { "*": "allow", "rm *": "ask", "git push*": "ask" } } }),
	);
	writeFileSync(
		join(agentDir, "drone", "workspaces.json"),
		JSON.stringify({ projects: { [projA]: { allowed: ["bash: git push*"] } } }),
	);
	try {
		const runner = createGateRunner(agentDir, { projectRoot: projA, cwd: projA });
		// Warm the isolated harness gate with a normal in-project tool call first.
		await expect(runner.run("read", { path: join(projA, "notes.txt") })).resolves.toBeUndefined();

		// 1. Sibling prefix-collision dir (/proj vs /proj-evil) must not reuse projA allowlist.
		const siblingRes = await runner.run("direct_job", {
			action: "submit",
			host: "local",
			root: projSibling,
			cwd: projSibling,
			command: "git push origin main",
		});
		expect(siblingRes).toMatchObject({ block: true });

		// 2. /tmp projectRoot must not leak rm exemption to non-tmp local direct_job cwd after warm-up.
		const rmRes = await runner.run("direct_job", {
			action: "submit",
			host: "local",
			root: homedir(),
			cwd: homedir(),
			command: "rm ./nonexistent-fixture-file",
		});
		expect(rmRes).toMatchObject({ block: true });

		// 3. Nonexistent child under an escaping symlink & relative ../ cwd must fail closed.
		const ancestorRes = await runner.run("direct_job", {
			action: "submit",
			host: "local",
			root: projA,
			cwd: join(escapeLink, "missing-subdir"),
			command: "rm ./nonexistent-fixture-file",
		});
		expect(ancestorRes).toMatchObject({ block: true });

		const relativeRes = await runner.run("direct_job", {
			action: "submit",
			host: "local",
			root: projA,
			cwd: "../proj-evil",
			command: "git push origin main",
		});
		expect(relativeRes).toMatchObject({ block: true });
		expect(runner.confirms.length).toBe(4);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
		rmSync(base, { recursive: true, force: true });
	}
});
