import { beforeEach, expect, it } from "vitest";
import { useKnowledgeStore } from "./knowledge";
import { useUiStore } from "./ui";

beforeEach(() => {
	useKnowledgeStore.setState({ note: null });
	useUiStore.getState().setView("chat");
});

it("opens the knowledge view with a pending note that is taken once", () => {
	useKnowledgeStore.getState().open("Library/a.md");
	expect(useUiStore.getState().view).toBe("knowledge");
	expect(useKnowledgeStore.getState().takeNote()).toBe("Library/a.md");
	expect(useKnowledgeStore.getState().takeNote()).toBeNull();
});

it("close returns to chat only from the knowledge view", () => {
	useKnowledgeStore.getState().open();
	useKnowledgeStore.getState().close();
	expect(useUiStore.getState().view).toBe("chat");
	useUiStore.getState().setView("schedule");
	useKnowledgeStore.getState().close();
	expect(useUiStore.getState().view).toBe("schedule");
});
