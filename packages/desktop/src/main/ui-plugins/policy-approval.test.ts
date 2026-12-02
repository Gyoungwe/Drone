import type { PluginCredentialSlot } from "@drone/backend";
import { beforeEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({ showMessageBox: vi.fn() }));
vi.mock("electron", () => ({ dialog: { showMessageBox: electron.showMessageBox } }));
const prompt = vi.hoisted(() => ({ openHostPrompt: vi.fn() }));
vi.mock("./host-prompt-window", () => ({ openHostPrompt: prompt.openHostPrompt }));

import { policyApprovalMessage, policySentences, requestPolicyApproval } from "./policy-approval";

const zoteroLocal: PluginCredentialSlot = {
	slot: "zotero-local",
	label: { zh: "Zotero 本机写入", en: "Zotero local writes" },
	hosts: ["127.0.0.1:23119"],
	header: "Zotero-API-Key",
	fields: ["serverId"],
	custody: "host-environment",
};
const webdav: PluginCredentialSlot = {
	slot: "webdav",
	label: { zh: "WebDAV 密码", en: "WebDAV password" },
	hosts: ["10.126.126.1:8080"],
	header: "Authorization",
	fields: [],
	authentication: "http-basic-digest",
	custody: "host-environment",
};
const runtimeEndpoint = { runtimeEndpoint: { allowed: true as const, credentialSlot: "webdav" } };

beforeEach(() => {
	electron.showMessageBox.mockReset();
	prompt.openHostPrompt.mockReset();
});

describe("the policy lines", () => {
	it("shows one line per host-kept secret and one for the runtime endpoint", () => {
		const knowledge = policySentences({ credentials: [webdav], networkPolicy: runtimeEndpoint });
		const research = policySentences({ credentials: [zoteroLocal] });
		expect(knowledge).toHaveLength(2);
		expect(research).toHaveLength(1);
		// Each kind of secret has its own sentence: a Zotero key is not described as a WebDAV password.
		expect(research[0]).not.toBe(knowledge[0]);
	});

	it("shows nothing for a slot the host keeps no secret for", () => {
		expect(policySentences({ credentials: [{ ...zoteroLocal, header: "X-Key" }] })).toEqual([]);
		expect(policySentences({ credentials: [{ ...webdav, custody: "user" }] })).toEqual([]);
	});

	it("has a sentence in both languages for every kind of secret and for the runtime endpoint", () => {
		const sentences = policySentences({ credentials: [zoteroLocal, webdav], networkPolicy: runtimeEndpoint });
		expect(sentences).toHaveLength(3);
		for (const sentence of sentences) {
			expect(sentence.zh.trim()).not.toBe("");
			expect(sentence.en.trim()).not.toBe("");
		}
	});

	it("shows one localized sentence for declared host event topics", () => {
		const sentences = policySentences({ hostEvents: ["inquiry.decision", "inquiry.compute"] });
		expect(sentences).toEqual([
			{
				zh: "• 读取你所有会话里的宿主事件（计算任务、决策），其中包含项目和会话标识、参数、哈希与产物信息。",
				en: "• Read host events from all your sessions (compute jobs, decisions), including project and session identifiers, parameters, hashes and artifact details.",
			},
		]);
		expect(policySentences({})).toEqual([]);
	});

	it("shows one localized sentence for a declared background model spend", () => {
		expect(policySentences({ requestsModelSpend: true })).toEqual([
			{
				zh: "• 允许该插件在会话中调用你配置的模型（会产生费用），之后不再逐次询问。",
				en: "• Let this plugin call your configured models during sessions (this may incur charges) without asking each time.",
			},
		]);
	});

	it("names the package and says the approval lasts for this version only", () => {
		const message = policyApprovalMessage({ pluginId: "@fixture/research", credentials: [zoteroLocal] });
		expect(
			message.zh.startsWith("@fixture/research 申请以下策略。仅对本版本生效；插件更新后会重新询问。"),
		).toBe(true);
		expect(
			message.en.startsWith(
				"@fixture/research requests the following policy. It applies to this version only; you are asked again after an update.",
			),
		).toBe(true);
	});
});

describe("the dialog", () => {
	it("defaults to Deny, treats dismissing as Deny, and approves only on Allow", async () => {
		electron.showMessageBox.mockResolvedValue({ response: 1 });
		expect(await requestPolicyApproval({ pluginId: "@fixture/research", credentials: [zoteroLocal] })).toBe(
			false,
		);
		const options = electron.showMessageBox.mock.calls[0]?.[0];
		expect(options).toMatchObject({ type: "question", defaultId: 1, cancelId: 1 });
		expect(options.buttons).toHaveLength(2);
		electron.showMessageBox.mockResolvedValue({ response: 0 });
		expect(await requestPolicyApproval({ pluginId: "@fixture/research", credentials: [zoteroLocal] })).toBe(
			true,
		);
	});

	it("asks on the window it is given with the policy lines, and approves only on Allow", async () => {
		const parent = { id: 7, isDestroyed: () => false } as never;
		const request = { pluginId: "@fixture/research", credentials: [zoteroLocal] };
		prompt.openHostPrompt.mockResolvedValue(false);
		expect(await requestPolicyApproval(request, parent)).toBe(false);
		expect(electron.showMessageBox).not.toHaveBeenCalled();
		const [window, shown] = prompt.openHostPrompt.mock.calls[0] ?? [];
		expect(window).toBe(parent);
		const line = policySentences(request)[0];
		expect(shown).toMatchObject({ approve: expect.any(String), deny: expect.any(String) });
		expect([line?.zh, line?.en].some((text) => text && shown.detail.includes(text))).toBe(true);
		expect(shown.title).toContain("@fixture/research");
		prompt.openHostPrompt.mockResolvedValue(true);
		expect(await requestPolicyApproval(request, parent)).toBe(true);
	});
});
