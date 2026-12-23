import { afterEach, describe, expect, it, vi } from "vitest";
import { bootMobileScript, type MockEl, walkEls } from "../../../test/helpers/mobile-web-test-harness";
import { renderMobileWebHtml } from "./mobile-web-app";
import { isMobileDevFixturesEnabled, MOBILE_DEV_FIXTURES_ENV } from "./mobile-web-dev-fixtures";
import type { MobileLinkPersisted } from "./policy";
import { MobileGatewayServer } from "./server";

const FIXTURE_MARKERS = ["buildBreakUiFixtures", "Wiśniewska", "northwind", "dev-fixture-toggle", "?data="];

const servers: MobileGatewayServer[] = [];
afterEach(async () => {
	vi.unstubAllEnvs();
	while (servers.length > 0) await servers.pop()?.close();
});

async function startGateway() {
	const state: MobileLinkPersisted = {
		enabled: true,
		accessMode: "collaborate",
		port: 0,
		pairingCode: "482913",
		pairingExpiresAt: Date.now() + 60_000,
		devices: [],
	};
	const invokeRpc = vi.fn(async () => []);
	const gw = new MobileGatewayServer({
		store: { read: async () => structuredClone(state), update: async (m) => m(structuredClone(state)) },
		invokeRpc,
		host: "127.0.0.1",
		portOverride: 0,
	});
	servers.push(gw);
	await gw.sync(state);
	const addr = gw.getAddress();
	if (!addr) throw new Error("gateway did not start");
	return { base: `http://127.0.0.1:${addr.port}`, invokeRpc };
}

function domSnapshot(getEl: (id: string) => MockEl) {
	return ["pair-screen", "app-screen", "chat-feed", "chat-alerts", "session-sheet-body", "view-projects"].map(
		(id) => walkEls(getEl(id)).map((n) => [n.tag, n.className, n.textContent, n.hidden]),
	);
}

describe("mobile dev fixtures stay out of the default page", () => {
	it("is enabled only by the explicit env switch", () => {
		expect(isMobileDevFixturesEnabled({})).toBe(false);
		expect(isMobileDevFixturesEnabled({ [MOBILE_DEV_FIXTURES_ENV]: "true" })).toBe(false);
		expect(isMobileDevFixturesEnabled({ [MOBILE_DEV_FIXTURES_ENV]: "1" })).toBe(true);
	});

	it("ships no fixture data or dataset switcher in the default page", () => {
		const html = renderMobileWebHtml();
		for (const marker of FIXTURE_MARKERS) expect(html).not.toContain(marker);
		const devHtml = renderMobileWebHtml({ devFixtures: true });
		expect(devHtml).toContain("buildBreakUiFixtures");
	});

	it("behaves identically with and without ?data=worst in the default page", async () => {
		const handler = (m: string) =>
			m === "sessions.list" ? [{ id: "s-1", title: "RNA-seq", cwd: "/w" }] : [];
		const plain = await bootMobileScript(handler);
		const withParam = await bootMobileScript(handler, undefined, { search: "?data=worst" });
		expect(withParam.fetchedUrls).toEqual(plain.fetchedUrls);
		expect(withParam.rpcCalls).toEqual(plain.rpcCalls);
		expect(withParam.fetchedUrls[0]).toBe("/api/health");
		expect(domSnapshot(withParam.getEl)).toEqual(domSnapshot(plain.getEl));
	});

	it("serves the same page for /?data=worst and keeps pairing auth when the switch is off", async () => {
		const { base, invokeRpc } = await startGateway();
		const plain = await (await fetch(`${base}/`)).text();
		const withParam = await (await fetch(`${base}/?data=worst`)).text();
		expect(withParam).toBe(plain);
		for (const marker of FIXTURE_MARKERS) expect(withParam).not.toContain(marker);
		const rpc = await fetch(`${base}/api/rpc?data=worst`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: base },
			body: JSON.stringify({ method: "sessions.list", args: [] }),
		});
		expect(rpc.status).toBe(401);
		expect(invokeRpc).not.toHaveBeenCalled();
	});

	it("embeds fixtures only when the host process opts in, and never calls the host with them", async () => {
		vi.stubEnv(MOBILE_DEV_FIXTURES_ENV, "1");
		const { base } = await startGateway();
		expect(await (await fetch(`${base}/`)).text()).toContain("buildBreakUiFixtures");
		const booted = await bootMobileScript(() => [], undefined, { devFixtures: true, search: "?data=worst" });
		expect(booted.fetchedUrls).toEqual([]);
		expect(walkEls(booted.getEl("session-sheet-body")).length).toBeGreaterThan(1);
	});
});
