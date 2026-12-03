import { afterEach, expect, it } from "vitest";
import { type ProjectMemoryEntry, promoteObservation } from "./promote";
import { MemoryStore } from "./store";

let store: MemoryStore;
afterEach(() => {
	store?.close();
});

const add = (projectId: string, sourceKey: string, title: string) =>
	store.add({ projectId, sessionId: "s1", sourceKey, kind: "command", title, body: "Error: 样本数不足" });

/** Stands in for pi-core's library (the composition root wires `saveMemoryAsUser`). */
function writer() {
	const written: ProjectMemoryEntry[] = [];
	return { written, write: (entry: ProjectMemoryEntry) => `${written.push(entry)}.md` };
}

it("hands the observation to the file writer and removes it from observations", () => {
	store = new MemoryStore(":memory:");
	add("p1", "c1", "Rscript deseq2.R");
	const [hit] = store.list("p1");
	const files = writer();
	expect(promoteObservation(store, "p1", hit?.id ?? 0, files.write)).toBe("1.md");
	expect(files.written).toHaveLength(1);
	expect(files.written[0]).toMatchObject({ type: "project", description: "Rscript deseq2.R" });
	expect(files.written[0]?.body).toContain("样本数不足");
	expect(files.written[0]).not.toHaveProperty("author");
	expect(store.list("p1")).toEqual([]);
	expect(store.search("p1", "deseq2")).toEqual([]);
});

it("refuses ids from another project and remove only touches this project", () => {
	store = new MemoryStore(":memory:");
	add("p2", "c1", "other");
	const other = store.list("p2")[0];
	const files = writer();
	expect(() => promoteObservation(store, "p1", other?.id ?? 0, files.write)).toThrow();
	expect(files.written).toEqual([]);
	expect(store.remove("p1", other?.id ?? 0, "user")).toBe(false);
	expect(store.remove("p2", other?.id ?? 0, "user")).toBe(true);
	expect(store.status("p2").count).toBe(0);
});
