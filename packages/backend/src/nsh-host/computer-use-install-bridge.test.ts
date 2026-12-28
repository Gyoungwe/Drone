import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
	const emitRoute = (content: string) =>
		listener?.("s1", {
			type: "message_end",
			message: {
				role: "custom",
				customType: "drone-route-hint",
				content,
				details: { v: 1, domains: ["external-apps"], named: [], source: "rule", confidence: 0.95 },
			},
		});
	const installCount = () =>
		emitted.flatMap((e) => e.steps ?? []).filter((s) => s.computerUseAction === "install").length;
	return { emitted, emitRoute, installCount, dispose };
}

function replayInstallCount(agentDir: string, text: string): number {
	const msg = {
		role: "assistant",
		text: "好的",
		timestamp: 1000,
		route: { domains: ["external-apps"], named: [], source: "rule", confidence: 0.95, text },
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

it("emits computerUseAction=install once for explicit desktop intent in live + replay, and stays silent when disabled", () => {
	const agentDir = makeTmp();
	const bridge = setupLiveBridge(agentDir);
	try {
		bridge.emitRoute("操作桌面应用");
		expect(bridge.installCount()).toBe(1);
		expect(replayInstallCount(agentDir, "操作桌面应用")).toBe(1);

		mkdirSync(join(agentDir, "drone", "nsh"), { recursive: true });
		writeFileSync(
			join(agentDir, "drone", "nsh", "settings.json"),
			JSON.stringify({ computerUseEnabled: false }),
		);
		bridge.emitted.length = 0;
		bridge.emitRoute("操作桌面应用");
		expect(bridge.installCount()).toBe(0);
		expect(replayInstallCount(agentDir, "操作桌面应用")).toBe(0);
	} finally {
		bridge.dispose();
	}
});

it("does not emit computerUseAction=install for non-desktop external-apps routes like Notion", () => {
	const agentDir = makeTmp();
	const bridge = setupLiveBridge(agentDir);
	try {
		bridge.emitRoute("查询 Notion 页面");
		expect(bridge.installCount()).toBe(0);
		expect(replayInstallCount(agentDir, "查询 Notion 页面")).toBe(0);
	} finally {
		bridge.dispose();
	}
});
