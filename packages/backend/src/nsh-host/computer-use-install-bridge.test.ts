import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPreTurnMessage, hintTurn } from "@gyoungwe/drone-harness";
import { afterEach, expect, it, vi } from "vitest";
import { mapSessionMessages } from "./conversation-trace";
import { bridgeBackendEvents } from "./events-bridge";
import type { NshHostContext } from "./types";

const tempDirs: string[] = [];
function makeTmp(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-cu-bridge-"));
	tempDirs.push(dir);
	return dir;
}

function setupLiveBridge(agentDir: string) {
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	const emitted: Array<{ type: string; steps?: Array<{ computerUseAction?: string }> }> = [];
	let listener: ((sid: string, ev: unknown) => void) | undefined;
	const dispose = bridgeBackendEvents(
		{
			sessions: {
				onEvent: (fn: (sid: string, ev: unknown) => void) => {
					listener = fn;
					return () => undefined;
				},
			} as unknown as NshHostContext["backend"]["sessions"],
		},
		(ev) => emitted.push(ev as (typeof emitted)[number]),
	);
	const emitMessage = (content: string, details: Record<string, unknown>) =>
		listener?.("s1", {
			type: "message_end",
			message: { role: "custom", customType: "drone-route-hint", content, details },
		});
	const installCount = () =>
		emitted.flatMap((e) => e.steps ?? []).filter((s) => s.computerUseAction === "install").length;
	return { emitted, emitMessage, installCount, dispose };
}

function replayInstallCount(agentDir: string, desktopControlIntent?: boolean): number {
	const msg = {
		role: "assistant",
		text: "好的",
		timestamp: 1000,
		route: {
			domains: ["external-apps"],
			named: [],
			source: "rule",
			confidence: 0.95,
			text: "已解锁外部应用技能（含 desktop-computer-use 桌面操控）",
			...(desktopControlIntent ? { desktopControlIntent: true } : {}),
		},
	} as unknown as Parameters<typeof mapSessionMessages>[0][number];
	return (
		mapSessionMessages([msg], agentDir)[0]?.processSteps?.filter((s) => s.computerUseAction === "install")
			.length ?? 0
	);
}

afterEach(() => {
	vi.unstubAllEnvs();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

it("emits computerUseAction=install once for explicit desktopControlIntent in live + replay, and stays silent when disabled", () => {
	const agentDir = makeTmp();
	const bridge = setupLiveBridge(agentDir);
	try {
		bridge.emitMessage("已解锁外部应用", {
			v: 1,
			domains: ["external-apps"],
			named: [],
			source: "rule",
			confidence: 0.95,
			desktopControlIntent: true,
		});
		expect(bridge.installCount()).toBe(1);
		expect(replayInstallCount(agentDir, true)).toBe(1);

		mkdirSync(join(agentDir, "drone", "nsh"), { recursive: true });
		writeFileSync(
			join(agentDir, "drone", "nsh", "settings.json"),
			JSON.stringify({ computerUseEnabled: false }),
		);
		bridge.emitted.length = 0;
		bridge.emitMessage("已解锁外部应用", {
			v: 1,
			domains: ["external-apps"],
			named: [],
			source: "rule",
			confidence: 0.95,
			desktopControlIntent: true,
		});
		expect(bridge.installCount()).toBe(0);
		expect(replayInstallCount(agentDir, true)).toBe(0);
	} finally {
		bridge.dispose();
	}
});

const BRIDGE_ENTRIES = [
	{
		name: "desktop-computer-use",
		kind: "skill" as const,
		domain: "external-apps",
		domainSource: "declared" as const,
		brief: "在后台无打扰操控本地桌面应用（agent-desktop）",
		key: "skill:desktop-computer-use",
		origin: "bundled" as const,
		scope: "user" as const,
		tools: [],
		fingerprint: "fp-cu",
		path: "/skills/desktop-computer-use/SKILL.md",
		description: "在后台无打扰操控本地桌面应用（agent-desktop）",
		tags: [],
	},
	{
		name: "notion-workspace",
		kind: "skill" as const,
		domain: "external-apps",
		domainSource: "declared" as const,
		brief: "读取和检索 Notion 页面",
		key: "skill:notion-workspace",
		origin: "bundled" as const,
		scope: "user" as const,
		tools: [],
		fingerprint: "fp-notion",
		path: "/skills/notion-workspace/SKILL.md",
		description: "读取和检索 Notion 页面",
		tags: [],
	},
];

it("integrates with real buildPreTurnMessage: no false positive on Notion, triggers on first-turn and second-turn Calculator", () => {
	const agentDir = makeTmp();
	const bridge = setupLiveBridge(agentDir);
	const runTurn = (prompt: string, skills: string[], domains: string[], alreadyExpanded = false) => {
		const turn = hintTurn(
			new Set(),
			{ domains: ["external-apps"], source: "rule", confidence: 0.95 },
			false,
			true,
			skills,
			domains,
		);
		if (alreadyExpanded && turn.hint) turn.hint.alreadyExpanded = true;
		const msg = buildPreTurnMessage(turn, undefined, undefined, prompt, false, BRIDGE_ENTRIES);
		bridge.emitMessage(
			String(msg?.message?.content ?? ""),
			(msg?.message?.details ?? {}) as Record<string, unknown>,
		);
		return msg;
	};
	try {
		const notionMsg = runTurn(
			"帮我查一下 Notion 里的项目文档",
			["desktop-computer-use", "notion-workspace"],
			["external-apps"],
		);
		expect(String(notionMsg?.message?.content)).toContain("desktop-computer-use");
		expect(bridge.installCount()).toBe(0);
		expect(replayInstallCount(agentDir, false)).toBe(0);

		runTurn("帮我操控桌面计算器算 7*8", ["desktop-computer-use"], ["external-apps"]);
		expect(bridge.installCount()).toBe(1);

		bridge.emitted.length = 0;
		const calcMsg2 = runTurn("帮我在后台操作计算器", [], [], true);
		expect(calcMsg2?.message).toBeDefined();
		expect(bridge.installCount()).toBe(1);
	} finally {
		bridge.dispose();
	}
});
