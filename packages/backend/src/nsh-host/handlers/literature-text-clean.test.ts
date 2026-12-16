import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { createNshRouter } from "../router";
import { privateState } from "../state";
import type { LiteratureRecord, NshHostContext } from "../types";
import { cleanLiteratureAbstract, cleanLiteratureTitle, decodeHtmlEntities } from "./literature-text-clean";

it("cleans JATS/HTML inline tags and entities in titles without breaking text", () => {
	expect(cleanLiteratureTitle("<i>fmd</i> / <i>fmd2/DHX16</i> splicing factor")).toBe(
		"fmd / fmd2/DHX16 splicing factor",
	);
	expect(
		cleanLiteratureTitle("Role of <jats:italic>cytochrome c</jats:italic> &amp; &#x2010;linked genes"),
	).toBe("Role of cytochrome c & ‐linked genes");
	expect(cleanLiteratureTitle("Double encoded &lt;i&gt;fmd&lt;/i&gt; title")).toBe(
		"Double encoded fmd title",
	);
	expect(decodeHtmlEntities("p &lt; 0.05 &amp; &quot;ok&quot; &#x2010; &#8211;")).toBe('p < 0.05 & "ok" ‐ –');
});

it("collapses broken isolated inline lines like cytochrome c oxidase and Ka/Ks while preserving paragraphs", () => {
	const brokenCytochrome = "We analyzed the cytochrome\n  c\n  oxidase subunit I gene in detail.";
	expect(cleanLiteratureAbstract(brokenCytochrome)).toBe(
		"We analyzed the cytochrome c oxidase subunit I gene in detail.",
	);

	const brokenKaKs = "The evolutionary ratio of\nK\na\n/\nK\ns\nwas estimated across lineages.";
	expect(cleanLiteratureAbstract(brokenKaKs)).toBe(
		"The evolutionary ratio of Ka/Ks was estimated across lineages.",
	);

	const blankLineBroken = "The cytochrome\n\nc\n\noxidase ratio\n\nK\n\na\n\n/\n\nK\n\ns\n\nremained low.";
	expect(cleanLiteratureAbstract(blankLineBroken)).toBe("The cytochrome c oxidase ratio Ka/Ks remained low.");

	const jatsAbstract =
		"<jats:p>The cytochrome <jats:italic>c</jats:italic> oxidase shows <i>K</i><sub>a</sub>/<i>K</i><sub>s</sub> &lt; 0.2 (p &lt; 0.05).</jats:p>" +
		"<jats:p>Second paragraph discusses &#x2010;mediated selection across genomes.</jats:p>";
	expect(cleanLiteratureAbstract(jatsAbstract)).toBe(
		"The cytochrome c oxidase shows Ka/Ks < 0.2 (p < 0.05).\n\nSecond paragraph discusses ‐mediated selection across genomes.",
	);
});

it("preserves normal multi-paragraph English and Chinese abstracts", () => {
	const multiEn =
		"Background: Mitochondrial genomes evolve rapidly under purifying selection.\n\nMethods: We sequenced 120 mitogenomes and calculated substitution rates.";
	expect(cleanLiteratureAbstract(multiEn)).toBe(multiEn);

	const multiZh =
		"本研究系统分析了线粒体基因组的选择压力与进化速率。\n\n结果表明核心编码基因受到显著的纯化选择作用。";
	expect(cleanLiteratureAbstract(multiZh)).toBe(multiZh);
});

it("cleans legacy dirty records on read in literature.list, literature.inspect, and literature.search", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "lit-clean-")));
	const agentDir = join(root, "agent");
	await mkdir(agentDir, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		emitEvent: () => undefined,
	};
	const state = privateState<LiteratureRecord[]>(ctx, "literature", () => []);
	await state.update(() => [
		{
			id: "legacy-1",
			title: "<i>fmd</i> / <i>fmd2/DHX16</i> controls splicing",
			authors: "Alice",
			journal: "Nature",
			year: 2025,
			doi: "10.1000/legacy-1",
			verification: "verified",
			abstractEn: "The cytochrome\n c\n oxidase had\nK\na\n/\nK\ns\n< 0.1.",
			abstractZh: "<p>中文摘要<i>斜体</i>测试。</p>",
			previewKind: "html",
			previewPath: "https://doi.org/10.1000/legacy-1",
		},
	]);

	const router = createNshRouter(ctx);
	const listed = (await router.invoke("literature.list", [])) as LiteratureRecord[];
	expect(listed[0]?.title).toBe("fmd / fmd2/DHX16 controls splicing");
	expect(listed[0]?.abstractEn).toBe("The cytochrome c oxidase had Ka/Ks < 0.1.");
	expect(listed[0]?.abstractZh).toBe("中文摘要斜体测试。");

	const inspected = (await router.invoke("literature.inspect", ["legacy-1"])) as LiteratureRecord;
	expect(inspected.title).toBe("fmd / fmd2/DHX16 controls splicing");
	expect(inspected.abstractEn).toBe("The cytochrome c oxidase had Ka/Ks < 0.1.");

	const searched = (await router.invoke("literature.search", ["Ka/Ks"])) as LiteratureRecord[];
	expect(searched.map((r) => r.id)).toEqual(["legacy-1"]);
});
