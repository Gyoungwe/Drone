import { DELIVERY_UNVERIFIED_NOTICE, KNOWLEDGE_PUBLICATION_FALLBACK_NOTICE } from "@drone/shared";
import { describe, expect, it } from "vitest";
import type { UIMessage } from "../../stores/transcript";
import { withheldKind } from "./withheld";

const assistant = (text: string): UIMessage => ({
	kind: "assistant",
	id: "a1",
	text,
	thinking: "",
	tools: [],
	timestamp: 1,
});

describe("withheldKind", () => {
	it("recognizes the host's own withheld-reply placeholders", () => {
		expect(withheldKind(assistant(DELIVERY_UNVERIFIED_NOTICE))).toBe("delivery");
		expect(withheldKind(assistant(`【知识库检查未通过】${KNOWLEDGE_PUBLICATION_FALLBACK_NOTICE}`))).toBe(
			"knowledge",
		);
		// 历史会话里落盘的旧文案同样以前缀开头
		expect(withheldKind(assistant("【知识库检查未通过】回答前检查发生错误，回答暂未展示。"))).toBe(
			"knowledge",
		);
	});

	it("leaves ordinary replies and user messages alone", () => {
		expect(withheldKind(assistant("This response could not be verified, says the model."))).toBeUndefined();
		expect(
			withheldKind({ kind: "user", id: "u1", text: DELIVERY_UNVERIFIED_NOTICE, images: [], timestamp: 1 }),
		).toBeUndefined();
	});
});
