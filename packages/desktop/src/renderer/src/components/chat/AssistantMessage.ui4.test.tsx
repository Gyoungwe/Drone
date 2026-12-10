import type { ChatRow } from "@drone/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { AssistantMessage } from "./AssistantMessage";
import { collectFirstAssistantRowKeys } from "./message-row-renderer";

vi.mock("../../i18n", () => ({
	useT: () => (key: string, params?: Record<string, string | number>) => {
		if (key === "message.runSummary") return `Ran ${params?.duration} · ${params?.count} steps`;
		if (key === "message.assistant") return "Assistant";
		if (key === "message.stepsSummary") return `${params?.count} steps`;
		return key;
	},
}));
vi.mock("../../stores/sessions", () => ({
	selectActiveSession: () => undefined,
	useSessionsStore: (
		selector: (state: {
			currentModel: { provider: string; modelId: string };
			models: { provider: string; id: string; label: string }[];
		}) => unknown,
	) =>
		selector({
			currentModel: { provider: "openai", modelId: "gpt-research" },
			models: [{ provider: "openai", id: "gpt-research", label: "GPT Research" }],
		}),
}));
vi.mock("./Markdown", () => ({ Markdown: ({ text }: { text: string }) => <p>{text}</p> }));
vi.mock("./MetaGroup", () => ({ MetaGroup: () => null }));

it("renders the real model and completed turn summary beside a long answer", () => {
	const longText = "同一条回答中的长文本。".repeat(200);
	const html = renderToStaticMarkup(
		<AssistantMessage
			text={longText}
			thinking=""
			tools={[]}
			metaInGroup
			turnTiming={{ turnIndex: 0, startedAt: 1_000, endedAt: 6_250 }}
		/>,
	);
	expect(html).toContain("gpt-research");
	expect(html).toContain("GPT Research");
	expect(html).toContain("Ran 5s · 0 steps");
	expect(html).toContain(longText.slice(0, 30));
});

it("does not invent timing when the transcript has no timing evidence", () => {
	const html = renderToStaticMarkup(<AssistantMessage text="回答" thinking="" tools={[]} metaInGroup />);
	expect(html).not.toContain("Ran");
	expect(html).not.toContain("undefined");
});

it("hides assistant-header and assistant-run-summary when showHeader is false", () => {
	const html = renderToStaticMarkup(
		<AssistantMessage
			text="续写段落正文"
			thinking=""
			tools={[]}
			metaInGroup
			showHeader={false}
			turnTiming={{ turnIndex: 0, startedAt: 1_000, endedAt: 6_250 }}
			turnStepCount={12}
		/>,
	);
	expect(html).not.toContain('data-testid="assistant-header"');
	expect(html).not.toContain('data-testid="assistant-run-summary"');
	expect(html).toContain("续写段落正文");
});

const msgRow = (
	key: string,
	message: Extract<ChatRow, { kind: "message" }>["message"],
	streaming = false,
): ChatRow => ({
	kind: "message",
	key,
	message,
	metaInGroup: false,
	showActions: true,
	streaming,
});

const assistantMsg = (
	id: string,
	text: string,
	timestamp: number,
	extra?: Partial<Extract<ChatRow, { kind: "message" }>["message"] & { kind: "assistant" }>,
): Extract<ChatRow, { kind: "message" }>["message"] => ({
	kind: "assistant",
	id,
	text,
	thinking: "",
	tools: [],
	timestamp,
	...extra,
});

it("selects exactly one first visible assistant row per user turn across multi-segment and multi-turn chats", () => {
	const rows: ChatRow[] = [
		msgRow("u1", { kind: "user", id: "u1", text: "第一轮", images: [], timestamp: 1 }),
		msgRow("a1-progress", assistantMsg("a1-progress", "", 2, { progress: { text: "准备中", kind: "plan" } })),
		msgRow(
			"a1-route",
			assistantMsg("a1-route", "", 3, {
				route: { domains: ["core"], source: "rule", confidence: 1, named: [], text: "第一轮" },
			}),
		),
		msgRow("a1-first", assistantMsg("a1-first", "第一段", 4)),
		msgRow("a1-second", assistantMsg("a1-second", "第二段", 5)),
		msgRow("a1-streaming", assistantMsg("streaming", "第三段", 6), true),
		{ kind: "turnDiff", key: "td-0", running: false, afterMetaGroup: false, entering: false },
		msgRow("u2", { kind: "user", id: "u2", text: "第二轮", images: [], timestamp: 7 }),
		msgRow("a2-first", assistantMsg("a2-first", "第二轮首段", 8)),
		msgRow("a2-second", assistantMsg("a2-second", "第二轮续写", 9)),
	];
	expect([...collectFirstAssistantRowKeys(rows)]).toEqual(["a1-first", "a2-first"]);
});
