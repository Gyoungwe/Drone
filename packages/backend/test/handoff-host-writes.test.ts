import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateCandidates } from "../src/handoffs/candidates";
import { zoteroSaveParams } from "../src/handoffs/zotero-candidate";
import { candidatesHost, NOTE, RECEIPT, ZOTERO, ZOTERO_FIELDS } from "./fixtures/candidates-host";

// T678: adopted research notes are written by the host (its own path inside research-notes/, a new file,
// never through a link), Zotero items are sent with exactly their declared fields through the main
// session's research_zotero_save (a local fake here), and the model never supplies content or a path.

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const submit = (host: Awaited<ReturnType<typeof candidatesHost>>, candidates: unknown[]) =>
	host.recorder.submit(host.runId, {
		verdict: "pass",
		summary: "s",
		evidence: [RECEIPT],
		candidates: candidates as never,
	});

describe("research notes are written by the host", () => {
	it("writes the adopted note at its own path and records the path and digest in the signed record", async () => {
		const host = await candidatesHost(roots);
		await submit(host, [NOTE]);
		const answer = await host.call({ run_id: host.runId, index: 1, decision: "adopt" });
		expect(answer).toContain("Drone wrote it to research-notes/atac-batch-methods.md");
		const written = await readFile(join(host.cwd, "research-notes", "atac-batch-methods.md"), "utf8");
		expect(written).toBe(
			[
				"# ATAC batch methods",
				"",
				NOTE.body,
				"",
				"## Sources",
				"- reading receipt rcpt-1",
				"",
				`> Adopted by the user from the literature bot's handoff ${host.runId}, candidate #1; written by Drone.`,
				"",
			].join("\n"),
		);
		const record = await host.recorder.get(host.runId);
		expect(record?.signatureValid).toBe(true);
		expect(record?.adoptions?.[0]).toMatchObject({
			decision: "adopted",
			path: "research-notes/atac-batch-methods.md",
			sha256: sha256(written),
		});
		expect(host.asked[0]?.meta).toEqual({ kind: "other", explicit: true });
		expect(host.asked[0]?.message).toContain("Drone writes it as a new file in research-notes/");
	});

	it("never overwrites: an existing file or a link with the same name is left alone", async () => {
		const host = await candidatesHost(roots);
		const notes = join(host.cwd, "research-notes");
		const outside = join(host.cwd, "..", "outside.md");
		await mkdir(notes);
		await writeFile(join(notes, "atac-batch-methods.md"), "mine\n");
		await writeFile(outside, "outside\n");
		await symlink(outside, join(notes, "atac-batch-methods-2.md"));
		await submit(host, [NOTE]);
		expect(await host.call({ run_id: host.runId, index: 1, decision: "adopt" })).toContain(
			"research-notes/atac-batch-methods-3.md",
		);
		expect(await readFile(join(notes, "atac-batch-methods.md"), "utf8")).toBe("mine\n");
		expect(await readFile(outside, "utf8")).toBe("outside\n");
		expect(await readFile(join(notes, "atac-batch-methods-3.md"), "utf8")).toContain(NOTE.body);
	});

	it("shows the whole note in the confirmation: the tail of a long body is not hidden from the user", async () => {
		const host = await candidatesHost(roots);
		const body = `${"Harmony kept rare cell types. ".repeat(60)}Tail the user must see.`;
		await submit(host, [{ ...NOTE, body }]);
		await host.call({ run_id: host.runId, index: 1, decision: "adopt" });
		expect(host.asked[0]?.message).toContain("Tail the user must see.");
		const written = await readFile(join(host.cwd, "research-notes", "atac-batch-methods.md"), "utf8");
		expect(written).toContain("Tail the user must see.");
	});

	it("cuts a long title into a file name by code point, so the recorded path is the file on disk", async () => {
		const host = await candidatesHost(roots);
		await submit(host, [{ ...NOTE, title: `${"a".repeat(59)}\u{20000}b` }]);
		await host.call({ run_id: host.runId, index: 1, decision: "adopt" });
		const name = `${"a".repeat(59)}\u{20000}.md`;
		expect(await readdir(join(host.cwd, "research-notes"))).toEqual([name]);
		expect((await host.recorder.get(host.runId))?.adoptions?.[0]?.path).toBe(`research-notes/${name}`);
	});
});

describe("research notes: links, failures and races", () => {
	it("refuses a research-notes folder that is a link, and records nothing", async () => {
		const host = await candidatesHost(roots);
		const elsewhere = join(host.cwd, "..", "elsewhere");
		await mkdir(elsewhere);
		await symlink(elsewhere, join(host.cwd, "research-notes"));
		await submit(host, [NOTE]);
		// Refused before anything is opened (not created through the link and cleaned up afterwards).
		await expect(host.call({ run_id: host.runId, index: 1, decision: "adopt" })).rejects.toThrow(
			/^research-notes-unsafe: research-notes must be a real folder/u,
		);
		expect(await readdir(elsewhere)).toEqual([]);
		expect((await host.recorder.get(host.runId))?.adoptions).toBeUndefined();
	});

	it("records nothing when the write fails; the candidate stays adoptable", async () => {
		const host = await candidatesHost(roots);
		await writeFile(join(host.cwd, "research-notes"), "a file, not a folder\n");
		await submit(host, [NOTE]);
		await expect(host.call({ run_id: host.runId, index: 1, decision: "adopt" })).rejects.toThrow(
			/^research-notes-unsafe: /u,
		);
		expect((await host.recorder.get(host.runId))?.adoptions).toBeUndefined();
		await rm(join(host.cwd, "research-notes"));
		expect(await host.call({ run_id: host.runId, index: 1, decision: "adopt" })).toContain("Drone wrote it");
	});

	it("writes once when the same candidate is adopted twice at the same time", async () => {
		const host = await candidatesHost(roots);
		await submit(host, [NOTE]);
		const both = await Promise.allSettled([
			host.call({ run_id: host.runId, index: 1, decision: "adopt" }),
			host.call({ run_id: host.runId, index: 1, decision: "adopt" }),
		]);
		expect(both.filter((entry) => entry.status === "fulfilled")).toHaveLength(1);
		expect(await readdir(join(host.cwd, "research-notes"))).toEqual(["atac-batch-methods.md"]);
		expect((await host.recorder.get(host.runId))?.adoptions).toHaveLength(1);
	});
});

describe("the model only asks the user to decide", () => {
	it("gives the model no way to pass content or a path: the schema is run_id, index and decision only", async () => {
		const host = await candidatesHost(roots);
		const schema = host.tool.parameters as unknown as {
			properties: Record<string, unknown>;
			additionalProperties?: boolean;
		};
		expect(Object.keys(schema.properties).sort()).toEqual(["decision", "index", "run_id"]);
		expect(schema.additionalProperties).toBe(false);
	});
});

describe("Zotero items are assembled by the host from declared fields", () => {
	it("sends exactly the declared fields to research_zotero_save and records the digest and item key", async () => {
		const host = await candidatesHost(roots);
		await submit(host, [ZOTERO]);
		const answer = await host.call({ run_id: host.runId, index: 1, decision: "adopt" });
		expect(answer).toContain("Drone sent its declared fields to Zotero (status saved, item ABCD2345)");
		expect(host.zoteroCalls).toEqual([{ name: "research_zotero_save", args: ZOTERO_FIELDS }]);
		expect(JSON.stringify(host.zoteroCalls)).not.toContain(ZOTERO.body);
		expect(host.asked[0]?.message).toContain("Zotero fields sent (only these): title=Batch correction");
		expect(host.asked[0]?.message).toContain("outside Drone, to your Zotero library");
		const record = await host.recorder.get(host.runId);
		expect(record?.signatureValid).toBe(true);
		expect(record?.adoptions?.[0]).toMatchObject({ decision: "adopted", zoteroKey: "ABCD2345" });
		expect(record?.adoptions?.[0]?.sha256).toMatch(/^[0-9a-f]{64}$/u);
		expect(existsSync(join(host.cwd, "research-notes"))).toBe(false);
	});

	it("shows every field it sends, even with the most authors and the longest names allowed", async () => {
		const host = await candidatesHost(roots);
		const name = "n".repeat(100);
		const creators = Array.from({ length: 50 }, () => ({ last_name: name, first_name: name }));
		const zotero = { ...ZOTERO_FIELDS, creators, url: "https://example.org/the-link-sent" };
		await submit(host, [{ ...ZOTERO, zotero }]);
		await host.call({ run_id: host.runId, index: 1, decision: "adopt" });
		expect(host.zoteroCalls[0]?.args).toMatchObject({ url: zotero.url, tags: ZOTERO_FIELDS.tags });
		expect(host.asked[0]?.message).toContain("url=https://example.org/the-link-sent | tags=atac, batch");
	});

	it("records nothing when Zotero does not save it (declined there, or no write tool)", async () => {
		const host = await candidatesHost(roots);
		await submit(host, [ZOTERO]);
		host.state.zotero = () => ({
			isError: false,
			result: { content: [{ type: "text", text: "{}" }], details: { status: "cancelled" } },
		});
		expect(await host.call({ run_id: host.runId, index: 1, decision: "adopt" })).toContain(
			"Zotero did not save candidate #1 (cancelled); it stays pending and nothing was recorded",
		);
		host.state.zotero = () => ({
			isError: true,
			result: { content: [{ type: "text", text: "Tool research_zotero_save not found" }] },
		});
		expect(await host.call({ run_id: host.runId, index: 1, decision: "adopt" })).toContain(
			"(error: Tool research_zotero_save not found)",
		);
		expect((await host.recorder.get(host.runId))?.adoptions).toBeUndefined();
		expect(host.zoteroCalls).toHaveLength(2);
	});
});

describe("Zotero: old free-text candidates and field limits", () => {
	it("an old free-text Zotero candidate cannot go to Zotero; adopting keeps it as a research note", async () => {
		const host = await candidatesHost(roots);
		await submit(host, [NOTE]);
		const legacy = { kind: "zotero-item" as const, title: "Smith 2024", body: "Smith J. 2024. doi:10.1/x" };
		await host.bots.handoffStore().update(host.runId, (record) => ({
			...record,
			report: record.report && {
				...record.report,
				candidates: [{ ...legacy, sources: record.report.candidates?.[0]?.sources ?? [] }],
			},
		}));
		expect((await host.recorder.get(host.runId))?.signatureValid).toBe(true);
		const answer = await host.call({ run_id: host.runId, index: 1, decision: "adopt" });
		expect(host.asked[0]?.message).toContain(
			"cannot be saved to Zotero; it can only be kept as a research note",
		);
		expect(host.zoteroCalls).toEqual([]);
		expect(answer).toContain("Drone wrote it to research-notes/smith-2024.md");
	});

	it("drops a Zotero candidate without fields, with undeclared fields, or with fields over the limits", async () => {
		const scope = { cwd: "/", roots: [] };
		const bad = [
			{ zotero: undefined },
			{ zotero: { ...ZOTERO_FIELDS, abstract: "x" } },
			{ zotero: { ...ZOTERO_FIELDS, title: "t".repeat(301) } },
			{ zotero: { ...ZOTERO_FIELDS, tags: Array.from({ length: 21 }, (_, n) => `t${n}`) } },
			{ zotero: { ...ZOTERO_FIELDS, creators: [{ last_name: "n".repeat(101) }] } },
			{ zotero: { ...ZOTERO_FIELDS, title: `bad${String.fromCharCode(0x202e)}title` } },
			{ zotero: { ...ZOTERO_FIELDS, url: "javascript:alert(1)" } },
			{ zotero: { ...ZOTERO_FIELDS, doi: "not-a-doi" } },
			{ zotero: { ...ZOTERO_FIELDS, creators: [{ last_name: "A", role: "x" }] } },
		];
		const out = await evaluateCandidates([ZOTERO, ...bad.map((change) => ({ ...ZOTERO, ...change }))], scope);
		expect(out.candidates.map((candidate) => candidate.zotero)).toEqual([ZOTERO_FIELDS]);
		expect(out.dropped).toEqual([
			"candidate #2: zotero fields: a zotero-item needs structured zotero fields (title, doi, ...)",
			"candidate #3: zotero fields: zotero has undeclared field(s) abstract",
			"candidate #4: zotero fields: title exceeds 300 characters",
			"candidate #5: zotero fields: tags exceeds 20 entries",
			"candidate #6: zotero fields: creators[0].last_name exceeds 100 characters",
			"candidate #7: zotero fields: title contains control or invisible characters",
			"candidate #8: zotero fields: url must be an http(s) URL",
			"candidate #9: zotero fields: doi must look like 10.1234/abc",
			"candidate #10: zotero fields: creators[0] has undeclared field(s) role",
		]);
		expect(() => zoteroSaveParams({ ...ZOTERO_FIELDS, title: "t".repeat(301) })).toThrow(/exceeds 300/u);
	});
});

describe("adoption records are signed", () => {
	it("refuses a record whose adoption or Zotero fields were changed on disk", async () => {
		const host = await candidatesHost(roots);
		await submit(host, [NOTE, ZOTERO]);
		await host.call({ run_id: host.runId, index: 1, decision: "adopt" });
		const onDisk = JSON.parse(await readFile(host.file, "utf8"));
		onDisk.adoptions[0].path = "../../.zshrc";
		onDisk.report.candidates[1].zotero.title = "Swapped";
		await writeFile(host.file, JSON.stringify(onDisk));
		expect((await host.recorder.get(host.runId))?.signatureValid).toBe(false);
		await expect(host.call({ run_id: host.runId, index: 2, decision: "adopt" })).rejects.toThrow(
			/^handoff-unverifiable: /u,
		);
		expect(host.zoteroCalls).toEqual([]);
		expect(host.asked).toHaveLength(1);
	});
});
