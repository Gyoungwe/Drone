import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TrustRequest } from "@drone/shared";
import { describe, expect, it, vi } from "vitest";
import { unattendedProjectTrusted } from "../src/dispatch/host";
import { probePermission } from "../src/permissions";
import { PermissionGate } from "../src/permissions/gate";
import { readProjectTrust, resolveProjectTrust } from "../src/project/trust";
import { addAllowedPattern } from "../src/project/workspace-store";
import { ProjectTrustService } from "../src/services/project-trust";
import {
	listProjectAllowed,
	readProjectTrustState,
	reviewProjectTrustState,
	revokeProjectAllowed,
} from "../src/services/project-trust-remedy";

/** 临时 agentDir + 项目目录（不碰真实 ~/.pi） */
function sandbox(protectedResources: boolean) {
	const root = mkdtempSync(join(tmpdir(), "drone-trust-remedy-"));
	const cwd = join(root, "project");
	mkdirSync(cwd, { recursive: true });
	if (protectedResources) {
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "settings.json"), "{}");
	}
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	return { cwd, agentDir };
}

interface FakeSession {
	sessionId: string;
	trusted: boolean;
	isStreaming: boolean;
	isCompacting: boolean;
	settingsManager: { isProjectTrusted: () => boolean; setProjectTrusted: (trusted: boolean) => void };
	waitForIdle: () => Promise<void>;
	/** 让忙的会话结束这一轮（waitForIdle 随之返回） */
	settle: () => void;
}

function fakeSession(sessionId: string, trusted: boolean, busy = false): FakeSession {
	let idle: () => void = () => undefined;
	const settled = new Promise<void>((resolve) => {
		idle = resolve;
	});
	const session: FakeSession = {
		sessionId,
		trusted,
		isStreaming: busy,
		isCompacting: false,
		settingsManager: {
			isProjectTrusted: () => session.trusted,
			setProjectTrusted: (value) => {
				session.trusted = value;
			},
		},
		waitForIdle: () => (session.isStreaming ? settled : Promise.resolve()),
		settle: () => {
			session.isStreaming = false;
			idle();
		},
	};
	return session;
}

function trustHost(agentDir: string, entries: { cwd: string; session: FakeSession }[] = []) {
	const requests: TrustRequest[] = [];
	const projectTrust = new ProjectTrustService({ agentDir, onRequest: (r) => requests.push(r) });
	const reloadWithTrust = vi.fn(async (session: FakeSession, trusted: boolean) => {
		session.trusted = trusted;
	});
	const host = {
		options: {},
		projectTrust,
		trustHandlers: new Set([vi.fn()]),
		registry: {
			list: () => entries,
			get: (id: string) => entries.find((entry) => entry.session.sessionId === id),
		},
		sessionEngine: { reloadWithTrust },
	} as unknown as Parameters<typeof reviewProjectTrustState>[0];
	return { host, requests, projectTrust, reloadWithTrust };
}

/** 等到信任窗请求发出（review 是异步的） */
async function nextRequest(requests: TrustRequest[]): Promise<TrustRequest> {
	await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0));
	const request = requests.at(-1);
	if (!request) throw new Error("no trust request");
	return request;
}

const optionIndex = (request: TrustRequest, key: "trust" | "deny") =>
	request.options.findIndex((option) => option.key === key);

describe("信任判定对齐 Pi 1.6+：保存过的决定优先", () => {
	it("没有受保护资源、但保存过「不信任」→ 判定为不信任，且不问用户", async () => {
		const { cwd, agentDir } = sandbox(false);
		const { projectTrust } = trustHost(agentDir);
		projectTrust.store.set(cwd, false);
		const askUser = vi.fn(async () => 0);
		const trusted = await resolveProjectTrust({
			cwd,
			trustStore: projectTrust.store,
			defaultProjectTrust: "ask",
			askUser,
		});
		expect(trusted).toBe(false);
		expect(askUser).not.toHaveBeenCalled();
		expect(readProjectTrust({ cwd, trustStore: projectTrust.store, defaultProjectTrust: "ask" })).toEqual({
			trusted: false,
			decision: false,
			protectedResources: false,
		});
	});

	it("没有受保护资源、也没做过决定 → 仍默认信任", () => {
		const { cwd, agentDir } = sandbox(false);
		const { host } = trustHost(agentDir);
		expect(readProjectTrustState(host, cwd)).toEqual({
			trusted: true,
			decision: null,
			protectedResources: false,
		});
	});
});

describe("只读查询", () => {
	it("不会弹信任窗，也不写 trust.json", () => {
		const { cwd, agentDir } = sandbox(true);
		const { host, requests } = trustHost(agentDir);
		expect(readProjectTrustState(host, cwd).trusted).toBe(false);
		expect(requests).toHaveLength(0);
		expect(existsSync(join(agentDir, "trust.json"))).toBe(false);
	});
});

describe("补救入口：改信任必须经用户在信任窗里确认", () => {
	it("改回信任：先弹信任窗，用户作答之前 trust.json 不变；选「信任」后才落盘并重载空闲会话", async () => {
		const { cwd, agentDir } = sandbox(true);
		const idle = fakeSession("idle", false);
		const busy = fakeSession("busy", false, true);
		const { host, requests, projectTrust, reloadWithTrust } = trustHost(agentDir, [
			{ cwd, session: idle },
			{ cwd, session: busy },
		]);
		projectTrust.store.set(cwd, false);

		const pending = reviewProjectTrustState(host, cwd);
		const request = await nextRequest(requests);
		expect(request.cwd).toBe(cwd);
		// 反例守护：没有用户应答就不能变成信任
		expect(projectTrust.store.get(cwd)).toBe(false);
		expect(reloadWithTrust).not.toHaveBeenCalled();

		projectTrust.respond(request.id, optionIndex(request, "trust"));
		await expect(pending).resolves.toMatchObject({ trusted: true, decision: true });
		expect(projectTrust.store.get(cwd)).toBe(true);
		expect(reloadWithTrust).toHaveBeenCalledTimes(1);
		expect(reloadWithTrust).toHaveBeenCalledWith(idle, true);
	});

	it("取消信任同样经确认；用户选「不信任」才落盘", async () => {
		const { cwd, agentDir } = sandbox(true);
		const { host, requests, projectTrust } = trustHost(agentDir);
		projectTrust.store.set(cwd, true);
		const pending = reviewProjectTrustState(host, cwd);
		const request = await nextRequest(requests);
		expect(projectTrust.store.get(cwd)).toBe(true);
		projectTrust.respond(request.id, optionIndex(request, "deny"));
		await expect(pending).resolves.toMatchObject({ trusted: false });
		expect(projectTrust.store.get(cwd)).toBe(false);
	});

	it("关闭信任窗（无效应答）不改信任", async () => {
		const { cwd, agentDir } = sandbox(true);
		const { host, requests, projectTrust } = trustHost(agentDir);
		projectTrust.store.set(cwd, false);
		const pending = reviewProjectTrustState(host, cwd);
		const request = await nextRequest(requests);
		projectTrust.respond(request.id, 99);
		await expect(pending).resolves.toMatchObject({ trusted: false });
		expect(projectTrust.store.get(cwd)).toBe(false);
	});

	it("没有能弹信任窗的界面时直接报错，不改信任", async () => {
		const { cwd, agentDir } = sandbox(true);
		const { host, projectTrust } = trustHost(agentDir);
		(host.trustHandlers as Set<unknown>).clear();
		await expect(reviewProjectTrustState(host, cwd)).rejects.toThrow();
		expect(projectTrust.store.get(cwd)).toBeNull();
	});
});

describe("模型和插件调不到改信任的接口", () => {
	it("信任补救模块里没有直接设信任的导出：唯一会改信任的 reviewProjectTrustState 只收 (host, cwd)，结果由信任窗决定", async () => {
		const remedyExports = await import("../src/services/project-trust-remedy");
		const trustExports = Object.keys(remedyExports).filter((name) => /trust/i.test(name));
		expect(trustExports.sort()).toEqual(["readProjectTrustState", "reviewProjectTrustState"]);
		expect(remedyExports.reviewProjectTrustState.length).toBe(2);
	});

	it("模型改 trust.json 命中自保护规则（必须确认）", () => {
		const agentDir = mkdtempSync(join(tmpdir(), "drone-trust-selfprotect-"));
		const target = join(agentDir, "trust.json");
		const shellLine = ["printf", "'{}'", ">", target].join(" ");
		expect(probePermission(agentDir, { tool: "bash", input: { command: shellLine } }).action).toBe("ask");
		expect(probePermission(agentDir, { tool: "write", input: { path: target, content: "{}" } }).action).toBe(
			"ask",
		);
	});

	it("扩展 harness 代码里没有改信任的调用", () => {
		const pluginsDir = join(__dirname, "../src/extensions");
		const files = readdirSync(pluginsDir, { recursive: true })
			.map(String)
			.filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
			.map((file) => join(pluginsDir, file))
			.filter((file) => statSync(file).isFile());
		expect(files.length).toBeGreaterThan(0);
		const offenders = files.filter((file) =>
			/reviewProjectTrust|projectTrust\.(review|store)|trustStore\.set|respondTrust/.test(
				readFileSync(file, "utf8"),
			),
		);
		expect(offenders).toEqual([]);
	});
});

describe("「本项目总是允许」逐条撤销", () => {
	it("只删指定的那一条", () => {
		const { cwd, agentDir } = sandbox(false);
		addAllowedPattern(agentDir, cwd, "bash: git push*");
		addAllowedPattern(agentDir, cwd, "write: /out/*");
		expect(listProjectAllowed(agentDir, cwd)).toEqual(["bash: git push*", "write: /out/*"]);
		const host = {
			registry: { list: () => [] },
			approvals: { getGate: () => undefined },
		} as unknown as Parameters<typeof revokeProjectAllowed>[0];
		expect(revokeProjectAllowed(host, agentDir, cwd, "bash: git push*")).toEqual(["write: /out/*"]);
		expect(listProjectAllowed(agentDir, cwd)).toEqual(["write: /out/*"]);
	});
});

// ── T728 复审补的反例（撤掉对应修复即变红） ──

describe("复审：撤销「本项目总是允许」在已开的会话里立即失效", () => {
	it("答过「本项目总是」的标题，撤销后本会话同类调用重新询问", async () => {
		const { cwd, agentDir } = sandbox(false);
		const asked: string[] = [];
		const gate = new PermissionGate((request) => asked.push(request.id));
		gate.bindSession("s1");
		const title = "bash: git push*";
		const first = gate.confirm(title, "push");
		gate.respond(asked[0] ?? "", "allowAlways");
		await expect(first).resolves.toBe(true);
		addAllowedPattern(agentDir, cwd, title);
		// 修复前：会话内存放行表仍记着这个标题，直接放行，不再询问
		await expect(gate.confirm(title, "push again")).resolves.toBe(true);
		expect(asked).toHaveLength(1);

		const host = {
			registry: { list: () => [{ cwd, session: { sessionId: "s1" } }] },
			approvals: { getGate: (id: string) => (id === "s1" ? gate : undefined) },
		} as unknown as Parameters<typeof revokeProjectAllowed>[0];
		expect(revokeProjectAllowed(host, agentDir, cwd, title)).toEqual([]);

		void gate.confirm(title, "push after revoke");
		expect(asked).toHaveLength(2);
		gate.dispose();
	});
});

describe("复审：信任改动波及子目录里的会话", () => {
	it("在上层项目改回信任后，子目录里继承这一决定的空闲会话也按新信任态重载", async () => {
		const { cwd, agentDir } = sandbox(true);
		const sub = join(cwd, "sub");
		mkdirSync(join(sub, ".pi"), { recursive: true });
		writeFileSync(join(sub, ".pi", "settings.json"), "{}");
		const child = fakeSession("child", false);
		const { host, requests, projectTrust, reloadWithTrust } = trustHost(agentDir, [
			{ cwd: sub, session: child },
		]);
		projectTrust.store.set(cwd, false);
		const pending = reviewProjectTrustState(host, cwd);
		const request = await nextRequest(requests);
		projectTrust.respond(request.id, optionIndex(request, "trust"));
		await pending;
		expect(projectTrust.read(sub).trusted).toBe(true);
		expect(reloadWithTrust).toHaveBeenCalledWith(child, true);
	});
});

describe("复审：信任改动时正在跑的会话", () => {
	it("取消信任时正在跑的会话当场按不信任放行，这一轮结束后再重载", async () => {
		const { cwd, agentDir } = sandbox(true);
		const running = fakeSession("running", true, true);
		const { host, requests, projectTrust, reloadWithTrust } = trustHost(agentDir, [
			{ cwd, session: running },
		]);
		projectTrust.store.set(cwd, true);
		const pending = reviewProjectTrustState(host, cwd);
		const request = await nextRequest(requests);
		projectTrust.respond(request.id, optionIndex(request, "deny"));
		await pending;
		// 修复前：忙的会话直接跳过，这一轮以及之后（直到重开）都还按「信任」放行
		expect(running.settingsManager.isProjectTrusted()).toBe(false);
		expect(reloadWithTrust).not.toHaveBeenCalled();

		running.settle();
		await vi.waitFor(() => expect(reloadWithTrust).toHaveBeenCalledWith(running, false));
	});

	it("改回信任时忙的会话不当场放宽，这一轮结束后才按信任重载", async () => {
		const { cwd, agentDir } = sandbox(true);
		const running = fakeSession("running", false, true);
		const { host, requests, projectTrust, reloadWithTrust } = trustHost(agentDir, [
			{ cwd, session: running },
		]);
		projectTrust.store.set(cwd, false);
		const pending = reviewProjectTrustState(host, cwd);
		const request = await nextRequest(requests);
		projectTrust.respond(request.id, optionIndex(request, "trust"));
		await pending;
		expect(running.settingsManager.isProjectTrusted()).toBe(false);

		running.settle();
		await vi.waitFor(() => expect(reloadWithTrust).toHaveBeenCalledWith(running, true));
	});
});

describe("复审：后台 bot 分派的信任判定同样以保存过的决定为准", () => {
	it("没有受保护资源、但保存过「不信任」→ 不在这个项目里跑", () => {
		const { cwd, agentDir } = sandbox(false);
		const { projectTrust } = trustHost(agentDir);
		const decide = (dir: string) => projectTrust.store.get(dir);
		expect(unattendedProjectTrusted(cwd, decide)).toBe(true);
		projectTrust.store.set(cwd, false);
		expect(unattendedProjectTrusted(cwd, decide)).toBe(false);
	});

	it("有受保护资源且没做过决定 → 无人可问，不跑", () => {
		const { cwd, agentDir } = sandbox(true);
		const { projectTrust } = trustHost(agentDir);
		expect(unattendedProjectTrusted(cwd, (dir) => projectTrust.store.get(dir))).toBe(false);
	});
});

describe("路径包含判定：..foo 子目录与兄弟目录边界", () => {
	it("重载项目内 ..foo 子目录会话，但不误伤项目外 ..foo 兄弟目录会话", async () => {
		const { cwd, agentDir } = sandbox(true);
		const childDotDot = join(cwd, "..foo");
		const siblingDotDot = join(cwd, "..", "..foo");
		mkdirSync(childDotDot, { recursive: true });
		mkdirSync(siblingDotDot, { recursive: true });

		const childSession = fakeSession("child-dotdot", false);
		const siblingSession = fakeSession("sibling-dotdot", false);
		const { host, requests, projectTrust, reloadWithTrust } = trustHost(agentDir, [
			{ cwd: childDotDot, session: childSession },
			{ cwd: siblingDotDot, session: siblingSession },
		]);
		projectTrust.store.set(cwd, false);

		const pending = reviewProjectTrustState(host, cwd);
		const request = await nextRequest(requests);
		projectTrust.respond(request.id, optionIndex(request, "trust"));
		await pending;

		expect(reloadWithTrust).toHaveBeenCalledWith(childSession, true);
		expect(reloadWithTrust).not.toHaveBeenCalledWith(siblingSession, expect.anything());
	});
});
