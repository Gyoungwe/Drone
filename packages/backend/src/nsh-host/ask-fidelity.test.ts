import { expect, it } from "vitest";
import { mapAskRequest, mapPermissionRequest } from "./events-bridge";

it("preserves kind, source, recommendation, allowCustomText, and structured options in mapAskRequest", () => {
	const mapped = mapAskRequest({
		id: "ask-rich-1",
		sessionId: "sess-1",
		toolCallId: "tc-ask-1",
		title: "选择文献检索策略",
		kind: "clarification",
		source: { botName: "literature", taskSummary: "核验 20 篇高被引论文" },
		questions: [
			{
				id: "q1",
				label: "数据库",
				prompt: "优先使用哪个数据库？",
				type: "single",
				required: true,
				allowCustomText: false,
				recommendation: {
					value: "openalex",
					reason: "覆盖开放全文与引用图谱",
					confidence: "high",
					basedOn: ["workspace-goals"],
				},
				options: [
					{ value: "openalex", label: "OpenAlex", description: "覆盖面广、支持引用网络", recommended: true },
					{ value: "pubmed", label: "PubMed", description: "生物医学权威摘要" },
					{ value: "arxiv", label: "arXiv" },
				],
			},
		],
	});
	expect(mapped).toEqual({
		requestId: "ask-rich-1",
		sessionId: "sess-1",
		title: "选择文献检索策略",
		kind: "clarification",
		source: { botName: "literature", taskSummary: "核验 20 篇高被引论文" },
		questions: [
			{
				id: "q1",
				prompt: "优先使用哪个数据库？",
				multiSelect: false,
				allowCustomText: false,
				recommendation: {
					value: "openalex",
					reason: "覆盖开放全文与引用图谱",
					confidence: "high",
					basedOn: ["workspace-goals"],
				},
				options: [
					{ label: "OpenAlex", description: "覆盖面广、支持引用网络", recommended: true },
					{ label: "PubMed", description: "生物医学权威摘要" },
					"arXiv",
				],
			},
		],
	});
});

it("keeps plain options backward-compatible and preserves authorization kind", () => {
	const plain = mapAskRequest({
		id: "ask-plain",
		sessionId: "sess-2",
		toolCallId: "tc-plain",
		title: "选择导出格式",
		kind: "authorization",
		questions: [
			{
				id: "q2",
				label: "格式",
				prompt: "选择导出格式",
				type: "multi",
				required: false,
				allowCustomText: true,
				options: [
					{ value: "csv", label: "CSV" },
					{ value: "md", label: "Markdown", recommended: true },
				],
			},
		],
	});
	expect(plain.kind).toBe("authorization");
	expect(plain.questions[0]).toEqual({
		id: "q2",
		prompt: "选择导出格式",
		multiSelect: true,
		allowCustomText: true,
		options: ["CSV", { label: "Markdown", recommended: true }],
	});
});

it("maps contextual permission request fields and low/high risk without stripping metadata", () => {
	const credPerm = mapPermissionRequest({
		id: "perm-cred-1",
		sessionId: "sess-2",
		title: "credential_grant:openalex",
		message: "提高检索额度",
		kind: "other",
		explicit: true,
		sessionOnly: true,
		scenario: "credential_grant",
		intentSummary: "授权使用已保存的 OpenAlex API 凭据（不暴露密文）",
		allowDenyFeedback: true,
		options: [
			{ id: "grant_global", effect: "grant_credential_global", label: "设为全部项目通用", recommended: true },
		],
		credentialContext: {
			provider: "openalex",
			providerDisplayName: "OpenAlex API",
			hasStoredAccount: true,
			targetConsumers: [{ kind: "plugin", id: "builtin:literature", label: "文献检索与引文核验" }],
			allowedDomains: ["api.openalex.org"],
			envKeys: ["OPENALEX_API_KEY"],
		},
	});
	expect(credPerm).toMatchObject({
		requestId: "perm-cred-1",
		risk: "low",
		scenario: "credential_grant",
		allowDenyFeedback: true,
		credentialContext: { provider: "openalex", hasStoredAccount: true },
	});

	const mcpReadPerm = mapPermissionRequest({
		id: "perm-mcp-read-1",
		sessionId: "sess-2",
		title: "mcp__zotero__search",
		message: "Search",
		kind: "other",
		scenario: "mcp_read",
	});
	expect(mcpReadPerm.risk).toBe("low");
});
