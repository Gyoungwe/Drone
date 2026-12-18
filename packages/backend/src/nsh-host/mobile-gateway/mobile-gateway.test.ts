import type { NetworkInterfaceInfo } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveGatewayOrigin, scoreGatewayInterfaceAddress } from "../handlers/mobile-link-handler";
import type { DroneEvent } from "../types";
import { renderMobileWebHtml } from "./mobile-web-app";
import { buildMobileWebScript } from "./mobile-web-script";
import { bootMobileScript, walkEls } from "./mobile-web-test-harness";
import { hashMobileToken, isAllowedMobileRpc, type MobileLinkPersisted } from "./policy";
import { MobileGatewayServer } from "./server";

const activeServers: MobileGatewayServer[] = [];

afterEach(async () => {
	while (activeServers.length > 0) {
		await activeServers.pop()?.close();
	}
});

function createMemoryStore(initial: MobileLinkPersisted) {
	let state: MobileLinkPersisted = structuredClone(initial);
	return {
		getState: () => state,
		async read() {
			return structuredClone(state);
		},
		async update(mutate: (old: MobileLinkPersisted) => MobileLinkPersisted) {
			state = structuredClone(mutate(structuredClone(state)));
			return structuredClone(state);
		},
	};
}

async function setupGateway(initialMode: "readonly" | "collaborate" = "readonly") {
	const listeners = new Set<(event: DroneEvent) => void>();
	const store = createMemoryStore({
		enabled: true,
		accessMode: initialMode,
		port: 0,
		pairingCode: "482913",
		pairingExpiresAt: Date.now() + 60_000,
		devices: [],
	});
	const invokeRpc = vi.fn(async (method: string, args: unknown[]) => {
		if (method === "sessions.list") return [{ id: "s-1", title: "RNA-seq 分析", cwd: "/tmp/proj" }];
		if (method === "sessions.send") return { accepted: true, args };
		return { method, args };
	});
	const gw = new MobileGatewayServer({
		store,
		invokeRpc,
		subscribeEvents: (fn) => {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		host: "127.0.0.1",
		portOverride: 0,
	});
	activeServers.push(gw);
	await gw.sync(store.getState());
	const addr = gw.getAddress();
	if (!addr) throw new Error("Expected bound gateway address");
	const baseUrl = `http://127.0.0.1:${addr.port}`;
	const emit = (event: DroneEvent) => {
		for (const fn of listeners) fn(event);
	};
	return { gw, store, invokeRpc, baseUrl, emit };
}

async function pairDevice(baseUrl: string, code: string, deviceName = "iPhone 16 Pro") {
	const pairRes = await fetch(`${baseUrl}/api/pair`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ code, deviceName }),
	});
	const setCookie = pairRes.headers.get("set-cookie") ?? "";
	const token = /drone_mobile_sid=([^;]+)/.exec(setCookie)?.[1] ?? "";
	const body = (await pairRes.json()) as {
		ok: boolean;
		device?: { id: string; name: string; tokenHash?: string };
	};
	return { pairRes, setCookie, token, cookieHeader: `drone_mobile_sid=${token}`, body };
}

describe("mobile gateway policy", () => {
	it("enforces readonly, collaborate, and hard-denied RPC boundaries", () => {
		expect(isAllowedMobileRpc("readonly", "sessions.list")).toBe(true);
		expect(isAllowedMobileRpc("readonly", "workspace.readFile")).toBe(false);
		expect(isAllowedMobileRpc("readonly", "mobile.signAsset")).toBe(true);
		expect(isAllowedMobileRpc("readonly", "knowledge.read")).toBe(true);
		expect(isAllowedMobileRpc("readonly", "literature.list")).toBe(true);
		expect(isAllowedMobileRpc("readonly", "sessions.send")).toBe(false);
		expect(isAllowedMobileRpc("readonly", "ops.approveAction")).toBe(false);
		expect(isAllowedMobileRpc("readonly", "knowledge.resolveProposal")).toBe(false);

		expect(isAllowedMobileRpc("collaborate", "sessions.send")).toBe(true);
		expect(isAllowedMobileRpc("collaborate", "ops.approveAction")).toBe(true);
		expect(isAllowedMobileRpc("collaborate", "knowledge.resolveProposal")).toBe(true);
		expect(isAllowedMobileRpc("collaborate", "literature.askAboutPaper")).toBe(true);

		const hardDenied = [
			"settings.authorizeProvider",
			"settings.logoutProvider",
			"settings.patch",
			"settings.addMcpServer",
			"settings.installSkill",
			"ops.addHost",
			"ops.prepareDirect",
			"sessions.delete",
			"workspace.writeFile",
			"settings.setMobileLinkPrefs",
			"settings.revokeMobileDevice",
		];
		for (const method of hardDenied) {
			expect(isAllowedMobileRpc("readonly", method)).toBe(false);
			expect(isAllowedMobileRpc("collaborate", method)).toBe(false);
		}
	});
});

describe("MobileGatewayServer static & pairing security", () => {
	it("serves offline mobile HTML and manifest on /pair and /manifest.json", async () => {
		const { baseUrl } = await setupGateway();
		const pairRes = await fetch(`${baseUrl}/pair?code=482913`);
		expect(pairRes.status).toBe(200);
		expect(pairRes.headers.get("x-frame-options")).toBe("DENY");
		expect(pairRes.headers.get("x-content-type-options")).toBe("nosniff");
		const html = await pairRes.text();
		expect(html).toContain("viewport-fit=cover");
		expect(html).toContain("Drone Mobile");
		expect(html).not.toContain("https://fonts.googleapis.com");

		const manifestRes = await fetch(`${baseUrl}/manifest.json`);
		expect(manifestRes.status).toBe(200);
		const manifest = (await manifestRes.json()) as { name: string; display: string };
		expect(manifest.name).toBe("Drone");
		expect(manifest.display).toBe("standalone");
	});

	it("rate-limits failed pairing attempts after 8 failures and blocks cross-origin POST", async () => {
		const { baseUrl } = await setupGateway();
		const crossOrigin = await fetch(`${baseUrl}/api/pair`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
			body: JSON.stringify({ code: "482913" }),
		});
		expect(crossOrigin.status).toBe(400);

		for (let i = 0; i < 8; i++) {
			const res = await fetch(`${baseUrl}/api/pair`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ code: "000000" }),
			});
			expect(res.status).toBe(401);
		}
		const blocked = await fetch(`${baseUrl}/api/pair`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ code: "482913" }),
		});
		expect(blocked.status).toBe(429);
	});
});

describe("MobileGatewayServer auth, RPC & SSE", () => {
	it("pairs with valid code, hashes token at rest, and enforces RPC ACL", async () => {
		const { store, baseUrl } = await setupGateway("readonly");
		const { pairRes, setCookie, token, cookieHeader, body } = await pairDevice(baseUrl, "482913");
		expect(pairRes.status).toBe(200);
		expect(setCookie).toContain("HttpOnly");
		expect(setCookie).toContain("SameSite=Strict");
		expect(token.length).toBeGreaterThanOrEqual(64);
		expect(body.device?.tokenHash).toBeUndefined();

		const persisted = store.getState().devices[0];
		expect(persisted?.tokenHash).toBe(hashMobileToken(token));
		expect(persisted?.tokenHash).not.toBe(token);

		const healthText = await (
			await fetch(`${baseUrl}/api/health`, { headers: { Cookie: cookieHeader } })
		).text();
		expect(healthText).not.toContain("482913");
		expect(healthText).not.toContain(persisted?.tokenHash ?? "missing");
		expect(JSON.parse(healthText)).toMatchObject({ ok: true, paired: true, deviceName: "iPhone 16 Pro" });

		const listRes = await fetch(`${baseUrl}/api/rpc`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: cookieHeader },
			body: JSON.stringify({ method: "sessions.list", args: [] }),
		});
		expect(listRes.status).toBe(200);
		expect(await listRes.json()).toMatchObject({ ok: true, data: [{ id: "s-1" }] });

		const sendDenied = await fetch(`${baseUrl}/api/rpc`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: cookieHeader },
			body: JSON.stringify({ method: "sessions.send", args: ["s-1", "hi"] }),
		});
		expect(sendDenied.status).toBe(403);
	});

	it("streams live SSE events and invalidates cookie immediately upon device revocation", async () => {
		const { gw, store, baseUrl, emit } = await setupGateway("collaborate");
		const { cookieHeader, body } = await pairDevice(baseUrl, "482913");
		const deviceId = body.device?.id ?? "";
		expect(deviceId).toBeTruthy();

		const sseAbort = new AbortController();
		const sseRes = await fetch(`${baseUrl}/api/events`, {
			headers: { Cookie: cookieHeader },
			signal: sseAbort.signal,
		});
		expect(sseRes.status).toBe(200);
		const reader = sseRes.body?.getReader();
		if (!reader) throw new Error("Expected SSE response body reader");
		const decoder = new TextDecoder();
		expect(decoder.decode((await reader.read()).value)).toContain("access_mode");

		emit({ type: "stream_delta", sessionId: "s-1", messageId: "m-1", delta: "你好" });
		expect(decoder.decode((await reader.read()).value)).toContain("你好");

		const nextState = await store.update((old) => ({
			...old,
			devices: old.devices.filter((d) => d.id !== deviceId),
		}));
		gw.disconnectDevice(deviceId);
		await gw.sync(nextState);
		sseAbort.abort();

		const afterRevoke = await fetch(`${baseUrl}/api/rpc`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: cookieHeader },
			body: JSON.stringify({ method: "sessions.list", args: [] }),
		});
		expect(afterRevoke.status).toBe(401);
	});
});

function makeIpv4Info(address: string, internal = false): NetworkInterfaceInfo {
	return {
		address,
		netmask: "255.255.255.0",
		family: "IPv4",
		mac: "00:00:00:00:00:00",
		internal,
		cidr: `${address}/24`,
	};
}

describe("mobile web Safari scroll, hidden filter & gateway IP selection", () => {
	it("renders Safari flex-shrink/touch-row CSS, dotfile filtering, and collapsible knowledge folders", () => {
		const html = renderMobileWebHtml();
		expect(html).toMatch(/\.list\s*\{[^}]*flex-shrink:\s*0/s);
		expect(html).toMatch(/\.list\s*\{[^}]*overflow:\s*visible/s);
		expect(html).toMatch(/\.list-row\s*\{[^}]*min-height:\s*52px/s);
		expect(html).toMatch(/\.sheet-body\s*\{[^}]*flex:\s*1;[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto/s);
		expect(html).toContain("function isHiddenPath(nameOrPath)");
		expect(html).toContain("expandedKnowledgeFolders");
		expect(html).toContain("显示隐藏/内部项");
		expect(html).toContain('entry.name.startsWith(".")');
		expect(html).toContain("显示隐藏文件");
		expect(html).toContain("modelRef: state.selectedModel");
		expect(html).toContain('"accept_project"');
		expect(html).toContain('"accept_global"');
		for (const label of ["对话", "项目与文件", "待审与知识", "文献精简版"]) {
			expect(html).toContain(`>${label}<`);
		}
		expect(() => new Function(buildMobileWebScript())).not.toThrow();
	});

	it("prefers utun private/CGNAT mesh IP over en0, proxy fake-IP, and non-private utun IP", () => {
		const mixedIfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = {
			lo0: [makeIpv4Info("127.0.0.1", true)],
			utun2: [makeIpv4Info("20.126.126.2")],
			utun3: [makeIpv4Info("198.18.0.1")],
			utun4: [makeIpv4Info("10.126.126.8")],
			en0: [makeIpv4Info("10.7.71.89")],
		};
		expect(resolveGatewayOrigin(8787, mixedIfaces)).toBe("http://10.126.126.8:8787");
		expect(scoreGatewayInterfaceAddress("utun3", "198.18.0.1")).toBeLessThan(0);
		expect(scoreGatewayInterfaceAddress("utun4", "10.126.126.8")).toBeGreaterThan(
			scoreGatewayInterfaceAddress("en0", "10.7.71.89"),
		);

		const lanFallbackIfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = {
			utun2: [makeIpv4Info("20.126.126.2")],
			utun3: [makeIpv4Info("198.18.0.1")],
			en0: [makeIpv4Info("10.7.71.89")],
		};
		expect(resolveGatewayOrigin(8787, lanFallbackIfaces)).toBe("http://10.7.71.89:8787");

		const fakeOnlyIfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = {
			lo0: [makeIpv4Info("127.0.0.1", true)],
			utun3: [makeIpv4Info("198.18.0.1")],
		};
		expect(resolveGatewayOrigin(8787, fakeOnlyIfaces)).toBe("http://127.0.0.1:8787");
	});
});

it("leaves IME Enter to the composer but submits plain Enter", async () => {
	const { getEl, rpcCalls } = await bootMobileScript(() => []);
	const input = getEl("chat-input");
	input.value = "拼音";
	const keydown = input.listeners.keydown?.[0] as (event: object) => void;
	const enter = { key: "Enter", preventDefault: vi.fn() };
	keydown({ ...enter, isComposing: true });
	keydown({ ...enter, keyCode: 229 });
	expect(rpcCalls.some(({ method }) => method === "sessions.create")).toBe(false);
	keydown(enter);
	expect(rpcCalls.filter(({ method }) => method === "sessions.create")).toHaveLength(1);
});
describe("mobile web multi-question ask", () => {
	it("collects multi-question and multi-select ask answers before submitting once", async () => {
		const { getEl, rpcCalls, emitSse } = await bootMobileScript((m) =>
			m === "sessions.list"
				? [{ id: "s-1", title: "分析", cwd: "/work/a" }]
				: m === "sessions.get"
					? { meta: { id: "s-1", title: "分析", cwd: "/work/a" }, messages: [] }
					: [],
		);
		emitSse({
			type: "ask_request",
			request: {
				requestId: "ask-multi-1",
				title: "实验参数确认",
				questions: [
					{ id: "q1", prompt: "选择测序类型", options: ["RNA-seq", "ATAC-seq"] },
					{ id: "q2", prompt: "选择分析步骤", options: ["QC", "DE", "GO"], multiSelect: true },
				],
			},
		});
		const findBtn = (t: string) =>
			walkEls(getEl("chat-alerts")).find((n) => n.tag === "button" && n.textContent === t);
		expect(findBtn("提交回答 (0/2)")?.disabled).toBe(true);
		findBtn("RNA-seq")?.click();
		expect(rpcCalls.some((c) => c.method === "sessions.respondAsk")).toBe(false);
		expect(findBtn("提交回答 (1/2)")?.disabled).toBe(true);
		findBtn("QC")?.click();
		findBtn("GO")?.click();
		findBtn("QC")?.click();
		findBtn("QC")?.click();
		expect(rpcCalls.some((c) => c.method === "sessions.respondAsk")).toBe(false);
		expect(findBtn("提交回答 (2/2)")?.disabled).toBe(false);
		findBtn("提交回答 (2/2)")?.click();
		await new Promise((r) => setTimeout(r, 10));
		expect(rpcCalls.filter((c) => c.method === "sessions.respondAsk")).toEqual([
			{ method: "sessions.respondAsk", args: ["ask-multi-1", { q1: "RNA-seq", q2: ["GO", "QC"] }] },
		]);
	});
});

describe("mobile web cross-project memory proposal ownership", () => {
	it("omits active chat projectCwd when adopting another project's pending memory proposal", async () => {
		const { getEl, rpcCalls } = await bootMobileScript((m) => {
			if (m === "sessions.list")
				return [
					{ id: "sess-b", title: "B", cwd: "/work/project-b" },
					{ id: "sess-a", title: "A", cwd: "/work/project-a" },
				];
			if (m === "sessions.get")
				return { meta: { id: "sess-b", title: "B", cwd: "/work/project-b" }, messages: [] };
			if (m === "ops.listProjects")
				return [
					{ name: "Project A", cwd: "/work/project-a" },
					{ name: "Project B", cwd: "/work/project-b" },
				];
			if (m === "memory.listProposals") {
				return [
					{ id: "mp-a1", sourcePath: "sess-a", title: "A的记忆1", summary: "s1", status: "pending" },
					{
						id: "mp-a2",
						sourcePath: "sess-a",
						cwd: "/work/project-a",
						title: "A的记忆2",
						summary: "s2",
						status: "pending",
					},
				];
			}
			return [];
		});
		const kView = getEl("view-knowledge");
		walkEls(kView)
			.find((n) => n.tag === "button" && n.textContent.startsWith("待审提案"))
			?.click();
		const nodes = walkEls(kView);
		expect(nodes.some((n) => n.textContent === "所属项目：Project A")).toBe(true);
		const acceptBtns = nodes.filter((n) => n.tag === "button" && n.textContent === "采纳到项目");
		acceptBtns[0]?.click();
		acceptBtns[1]?.click();
		await new Promise((r) => setTimeout(r, 10));
		expect(rpcCalls.filter((c) => c.method === "memory.resolveProposal")).toEqual([
			{ method: "memory.resolveProposal", args: ["mp-a1", "accept_project"] },
			{
				method: "memory.resolveProposal",
				args: ["mp-a2", "accept_project", { projectCwd: "/work/project-a" }],
			},
		]);
	});
});

describe("mobile web break-ui worst-case resilience", () => {
	it("formats thousands separators, omits empty optional permission subjects, middle-truncates long filenames, and caps 1,000+ rows at 80", async () => {
		const { getEl, emitSse } = await bootMobileScript((m) => {
			if (m === "sessions.list") {
				return Array.from({ length: 120 }, (_, i) => ({
					id: `s-${i}`,
					title: i === 0 ? "   " : `Session ${i}`,
					cwd: "/work/a",
					messageCount: i === 0 ? 1284 : Number.NaN,
				}));
			}
			if (m === "sessions.get") {
				return {
					meta: { id: "s-0", title: "   ", cwd: "/work/a" },
					messages: [
						{
							id: "m1",
							role: "assistant",
							content: "生成 /results/Q3_scVI_Atlas_Integration_FINAL_(revised)_v12_[approved_by_PI].tsv",
						},
					],
				};
			}
			return [];
		});
		emitSse({
			type: "permission_request",
			request: { requestId: "p-empty", action: "   ", subject: "   " },
		});
		getEl("btn-sessions").click();
		const drawerNodes = walkEls(getEl("session-sheet-body"));
		expect(drawerNodes.filter((n) => n.tag === "button" && n.className.startsWith("list-row")).length).toBe(80);
		expect(drawerNodes.some((n) => n.textContent.includes("1,284 条"))).toBe(true);
		expect(drawerNodes.some((n) => n.textContent.includes("显示更多会话"))).toBe(true);

		const alertNodes = walkEls(getEl("chat-alerts"));
		expect(alertNodes.some((n) => n.textContent === "等你定 · 权限审批")).toBe(true);
		expect(alertNodes.some((n) => n.className === "card-sub mono")).toBe(false);

		const chipNodes = walkEls(getEl("chat-feed"));
		const chipName = chipNodes.find((n) => n.className === "file-chip-name");
		expect(chipName?.textContent).toContain("…");
		expect(chipName?.textContent.endsWith(".tsv")).toBe(true);
	});
});

describe("mobile-native platform baseline", () => {
	it("ships interactive-widget viewport, scheme-aware theme-color, gated :hover, coarse-pointer 16px select, and overscroll containment without disabling zoom", () => {
		const html = renderMobileWebHtml();
		expect(html).toContain("interactive-widget=resizes-content");
		expect(html).not.toContain("user-scalable=no");
		expect(html).not.toContain("maximum-scale=1");
		expect(html).toContain('media="(prefers-color-scheme: light)"');
		expect(html).toContain('media="(prefers-color-scheme: dark)"');
		expect(html).toContain('enterkeyhint="send"');
		expect(html).toContain("overscroll-behavior: none");
		expect(html).toContain("overscroll-behavior: contain");
		expect(html).toContain("touch-action: manipulation");
		expect(html).toContain("@media (hover: hover) and (pointer: fine)");
		expect(html).toContain("@media (pointer: coarse)");
	});
});

describe("review-animations motion craft", () => {
	it("uses custom Emil cubic-bezier curves, asymmetric sheet/button timing, GPU-only properties, and prefers-reduced-motion", () => {
		const html = renderMobileWebHtml();
		expect(html).not.toContain("transition: all");
		expect(html).not.toContain("scale(0)");
		expect(html).toContain("--ease-out: cubic-bezier(0.23, 1, 0.32, 1)");
		expect(html).toContain("--ease-drawer: cubic-bezier(0.32, 0.72, 0, 1)");
		expect(html).toContain("translateY(100%)");
		expect(html).toContain("@media (prefers-reduced-motion: reduce)");
	});
});

describe("emil-design-eng craft polish", () => {
	it("ships semi-transparent hairline borders, sheet drag grabber with momentum velocity dismissal (>0.11), and visibility-aware toast timer pause", () => {
		const html = renderMobileWebHtml();
		expect(html).toContain("--line: rgba(28, 27, 24, 0.09)");
		expect(html).toContain('class="sheet-grabber"');
		expect(html).toContain("velocity > 0.11");
		expect(html).toContain("visibilitychange");
	});
});
