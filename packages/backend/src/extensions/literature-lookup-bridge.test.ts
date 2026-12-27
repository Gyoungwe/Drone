import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventBus } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it } from "vitest";
import {
	answerLiteratureLookupText,
	LITERATURE_LOOKUP_TEXT_TOPIC,
	lookupLiteratureVaultText,
} from "./literature-lookup-bridge";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-lit-bridge-"));
	tempDirs.push(dir);
	mkdirSync(join(dir, "drone", "nsh", "literature-files"), { recursive: true });
	return dir;
}

it("returns abstract and cached PDF pages for matching DOI, ID, and title", async () => {
	const agentDir = makeAgentDir();
	const sha = "a".repeat(64);
	writeFileSync(
		join(agentDir, "drone", "nsh", "literature.json"),
		JSON.stringify([
			{
				id: "paper-1",
				title: "Permutation Controls in Genomics",
				authors: "Doe J",
				journal: "Nature Medicine",
				year: 2026,
				doi: "10.1038/s41591-026-00001-x",
				sha256: sha,
				abstractEn: "Full-pipeline label permutations prevent false positives.",
				abstractZh: "全流程标签置换防止假阳性。",
				verification: "verified",
				previewKind: "pdf",
				previewPath: "https://doi.org/10.1038/s41591-026-00001-x",
			},
		]),
	);
	writeFileSync(
		join(agentDir, "drone", "nsh", "literature-files", `${sha}.pages.json`),
		JSON.stringify({ formatVersion: 2, pageCount: 2, pages: ["Page 1 intro text", "Page 2 MDE results"] }),
	);

	const byDoi = await lookupLiteratureVaultText(agentDir, "doi:10.1038/S41591-026-00001-X");
	expect(byDoi?.abstractEn).toContain("label permutations");
	expect(byDoi?.abstractZh).toContain("全流程标签置换");
	expect(byDoi?.abstractText).toContain("label permutations");
	expect(byDoi?.pages).toEqual(["Page 1 intro text", "Page 2 MDE results"]);

	const byId = await lookupLiteratureVaultText(agentDir, "vault:paper-1");
	expect(byId?.pages?.length).toBe(2);

	const byTitle = await lookupLiteratureVaultText(agentDir, "permutation controls in genomics");
	expect(byTitle?.abstractEn).toBe(byDoi?.abstractEn);
});

it("rejects symlink escapes and safely returns null on missing or malformed files", async () => {
	const agentDir = makeAgentDir();
	expect(await lookupLiteratureVaultText(agentDir, "doi:10.1000/missing")).toBeNull();

	const outside = join(agentDir, "outside.json");
	writeFileSync(outside, JSON.stringify([{ id: "x", doi: "10.1000/evil", abstractEn: "secret" }]));
	let symlinkCreated = true;
	try {
		symlinkSync(outside, join(agentDir, "drone", "nsh", "literature.json"));
	} catch (err) {
		if (process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM") {
			symlinkCreated = false;
		} else {
			throw err;
		}
	}
	if (symlinkCreated) {
		expect(await lookupLiteratureVaultText(agentDir, "doi:10.1000/evil")).toBeNull();
	}

	const agentDir2 = makeAgentDir();
	writeFileSync(join(agentDir2, "drone", "nsh", "literature.json"), "{not-valid-json");
	expect(await lookupLiteratureVaultText(agentDir2, "doi:10.1000/any")).toBeNull();
});

it("answers drone:literature/lookup-text/v1 synchronously with a resolving promise", async () => {
	const agentDir = makeAgentDir();
	writeFileSync(
		join(agentDir, "drone", "nsh", "literature.json"),
		JSON.stringify([
			{
				id: "p2",
				title: "Test",
				authors: "A",
				journal: "J",
				year: 2026,
				doi: "10.1234/test.1",
				abstractEn: "Observed effect size was 0.85.",
				abstractZh: "",
				verification: "verified",
				previewKind: "html",
				previewPath: "",
			},
		]),
	);

	const emitter = new EventEmitter();
	const bus: EventBus = {
		emit: (topic, payload) => {
			emitter.emit(topic, payload);
		},
		on: (topic, handler) => {
			emitter.on(topic, handler);
			return () => emitter.off(topic, handler);
		},
	};
	const stop = answerLiteratureLookupText(bus, agentDir);
	const replies: unknown[] = [];
	bus.emit(LITERATURE_LOOKUP_TEXT_TOPIC, {
		v: 1,
		refId: "doi:10.1234/test.1",
		reply: (val: unknown) => replies.push(val),
	});
	expect(replies.length).toBe(1);
	const result = (await replies[0]) as { abstractText?: string } | null;
	expect(result?.abstractText).toContain("Observed effect size was 0.85.");
	stop();
});
