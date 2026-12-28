import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mapSessionMessages } from "./conversation-trace";
import { bridgeBackendEvents } from "./events-bridge";
import type { NshHostContext } from "./types";

const tempDirs: string[] = [];
function makeTmp(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-cu-bridge-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	vi.unstubAllEnvs();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("P0-3 missing-binary install action end-to-end (live bridge + replay)", () => {
	it("emits computerUseAction=install once in both live bridge and replay without model repetition, and stays silent when disabled", () => {
		const agentDir = makeTmp();
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);

		const emitted: Array<{ type: string; steps?: Array<{ computerUseAction?: string }> }> = [];
		let sessionListener: ((sid: string, ev: unknown) => void) | undefined;
		const dispose = bridgeBackendEvents(
			{
				sessions: {
					onEvent: (fn: (sid: string, ev: unknown) => void) => {
						sessionListener = fn;
						return () => undefined;
					},
				} as unknown as NshHostContext["backend"]["sessions"],
			},
			(ev) => emitted.push(ev as (typeof emitted)[number]),
		);

		const routeMsg = {
			role: "custom",
			customType: "drone-route-hint",
			content: "操作桌面应用",
			details: { v: 1, domains: ["external-apps"], named: [], source: "rule", confidence: 0.95 },
		};
		sessionListener?.("s1", { type: "message_end", message: routeMsg });
		const liveInstallSteps = emitted
			.flatMap((e) => e.steps ?? [])
			.filter((s) => s.computerUseAction === "install");
		expect(liveInstallSteps).toHaveLength(1);

		const replayMsg = {
			role: "assistant",
			text: "好的",
			timestamp: 1000,
			route: { domains: ["external-apps"], mode: "rule" },
		} as unknown as Parameters<typeof mapSessionMessages>[0][number];
		const replayed = mapSessionMessages([replayMsg], agentDir);
		expect(replayed[0]?.processSteps?.filter((s) => s.computerUseAction === "install")).toHaveLength(1);

		mkdirSync(join(agentDir, "drone", "nsh"), { recursive: true });
		writeFileSync(
			join(agentDir, "drone", "nsh", "settings.json"),
			JSON.stringify({ computerUseEnabled: false }),
		);
		emitted.length = 0;
		sessionListener?.("s1", { type: "message_end", message: routeMsg });
		expect(
			emitted.flatMap((e) => e.steps ?? []).filter((s) => s.computerUseAction === "install"),
		).toHaveLength(0);
		const disabledReplay = mapSessionMessages([replayMsg], agentDir);
		expect(disabledReplay[0]?.processSteps?.filter((s) => s.computerUseAction === "install")).toHaveLength(0);
		dispose();
	});
});
