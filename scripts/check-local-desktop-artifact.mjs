#!/usr/bin/env node
/**
 * Verify the local Electron build as a deterministic artifact.
 *
 * This deliberately does not launch Electron or claim a visual screenshot. It
 * checks the files that `npm run build` emits, the resources copied by the
 * desktop package, and the source/compiled markers for the four planned
 * viewport routes. Use `--strict` after staging package resources to turn
 * optional staged-resource checks into hard failures.
 */
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { createCheckRecorder, exists, getCliArg, hashDirectoryFiles } from "./lib/artifact-check-utils.mjs";
import { REPO_ROOT as ROOT } from "./lib/script-utils.mjs";

const args = process.argv.slice(2);
const repoRoot = resolve(getCliArg(args, "--root") ?? ROOT);
const strict = args.includes("--strict");
const outRoot = join(repoRoot, "packages", "desktop", "out");
const reportPath = resolve(
	getCliArg(args, "--out") ?? join(repoRoot, ".local", "desktop-artifact-acceptance.json"),
);

const report = {
	schema: 1,
	kind: "desktop-local-build-artifact",
	mode: "local-build-artifact",
	realDesktop: false,
	screenshots: false,
	strict,
	repoRoot,
	checks: [],
	viewports: [],
	startedAt: new Date().toISOString(),
};

const addCheck = createCheckRecorder(report.checks);
const readText = (path) => readFile(path, "utf8");
const sourcePath = (rel) => join(repoRoot, rel);

async function requireFile(rel, id, detail = rel) {
	const ok = await exists(join(repoRoot, rel));
	addCheck(id, ok ? "PASS" : "FAIL", ok ? detail : `missing ${rel}`, { paths: [rel] });
	return ok;
}

const VIEWPORT_SPECS = [
	{
		id: "home",
		width: 1440,
		height: 900,
		sources: [
			"packages/desktop/src/renderer/src/v2/AppV2.tsx",
			"packages/desktop/src/renderer/src/v2/blocks/HomeBlock.tsx",
		],
		markers: ["app-v2", "v2-home"],
	},
	{
		id: "knowledge",
		width: 1440,
		height: 900,
		sources: ["packages/desktop/src/renderer/src/v2/knowledge/KnowledgeMemoryView.tsx"],
		markers: ["knowledge-memory-view"],
	},
	{
		id: "skills-connections",
		width: 1280,
		height: 800,
		sources: ["packages/desktop/src/renderer/src/v2/skills/SkillsView.tsx"],
		markers: ["v2-skills", "listConfiguredPackages", "getLoadedResources"],
	},
	{
		id: "hosts",
		width: 1280,
		height: 800,
		sources: [
			"packages/desktop/src/renderer/src/v2/hosts/HostsView.tsx",
			"packages/desktop/src/renderer/src/components/workbench/WorkbenchNav.tsx",
		],
		markers: ["v2-hosts", "listHosts"],
	},
];

async function checkExtensionLockContract(sourceText, compiledText) {
	const lockRel = "packages/desktop/extension-packages/extensions.lock.json";
	const extensionNames = [];
	let lockValid = false;
	try {
		const entries = Object.entries(JSON.parse(await readText(sourcePath(lockRel)))?.packages ?? {});
		lockValid =
			entries.length > 0 &&
			entries.every(
				([name, e]) =>
					name.startsWith("@gyoungwe/") &&
					typeof e?.version === "string" &&
					e.version.length > 0 &&
					typeof e?.asset === "string" &&
					e.asset.endsWith(".tgz") &&
					/^[0-9a-f]{64}$/u.test(String(e?.sha256 ?? "")),
			);
		if (lockValid) extensionNames.push(...entries.map(([name]) => name));
	} catch {
		lockValid = false;
	}
	const extensionSourcePaths = [
		"packages/harness/package.json",
		"packages/harness/src/index.ts",
		"packages/desktop/src/main/ipc/packages.ts",
	];
	const extensionSource = (await Promise.all(extensionSourcePaths.map(sourceText))).join("\n");
	const extensionSourceMarkers = [
		'"@gyoungwe/drone-harness"',
		"droneHarness",
		"registerPackagesIpc",
		"listConfiguredPackages",
		"installPackage",
	];
	const extensionCompiledMarkers = ["listConfiguredPackages", "installPackage", "searchCatalog"];
	const stagedOk =
		!strict ||
		(
			await Promise.all(
				extensionNames.map((name) =>
					exists(sourcePath(`packages/desktop/extension-packages/node_modules/${name}/package.json`)),
				),
			)
		).every(Boolean);
	const extensionOk =
		lockValid &&
		stagedOk &&
		extensionSourceMarkers.every((marker) => extensionSource.includes(marker)) &&
		extensionCompiledMarkers.every((marker) => compiledText.includes(marker));
	addCheck(
		"extension-packages-harness-contract",
		extensionOk ? "PASS" : "FAIL",
		extensionOk
			? `validated ${extensionNames.length} locked pure Pi extensions, @gyoungwe/drone-harness and packages IPC`
			: "extension lock, @gyoungwe/drone-harness or packages IPC contract is incomplete",
		{
			lockPath: lockRel,
			extensionNames,
			sourcePaths: extensionSourcePaths,
			markers: extensionSourceMarkers.concat(extensionCompiledMarkers),
			strictStagedChecked: strict,
		},
	);
}

async function run() {
	assert(await exists(outRoot), `desktop build output is missing: ${outRoot}`);
	const snapshot = await hashDirectoryFiles(outRoot);
	report.artifact = {
		root: relative(repoRoot, outRoot),
		fileCount: snapshot.files.length,
		sha256: snapshot.sha256,
	};

	for (const rel of [
		"packages/desktop/out/main/index.js",
		"packages/desktop/out/preload/index.cjs",
		"packages/desktop/out/renderer/index.html",
	])
		await requireFile(rel, "build-output", "required Electron output present");
	const rendererFiles = snapshot.files.filter(
		(file) => file.startsWith("renderer/assets/") && /\.(?:js|css)$/u.test(file),
	);
	addCheck(
		"build-assets",
		rendererFiles.length > 1 ? "PASS" : "FAIL",
		rendererFiles.length > 1
			? `renderer emitted ${rendererFiles.length} JS/CSS assets`
			: "renderer asset graph is incomplete",
		{ paths: rendererFiles.slice(0, 12) },
	);

	const html = await readText(join(outRoot, "renderer/index.html"));
	const htmlContract = [
		["root mount", /<div id="root"><\/div>/u],
		["CSP", /Content-Security-Policy/u],
		["module entry", /<script type="module"[^>]+src="\.\/assets\//u],
		["stylesheet", /<link rel="stylesheet"[^>]+href="\.\/assets\//u],
	];
	addCheck(
		"renderer-shell",
		htmlContract.every(([, pattern]) => pattern.test(html)) ? "PASS" : "FAIL",
		"renderer index has root, CSP, module entry and stylesheet contracts",
		{ markers: htmlContract.map(([name]) => name) },
	);

	const compiledPaths = snapshot.files.filter((file) => /\.(?:js|cjs|css|html)$/u.test(file));
	const compiledText = (await Promise.all(compiledPaths.map((file) => readText(join(outRoot, file))))).join(
		"\n",
	);
	const sourceTextCache = new Map();
	const sourceText = async (rel) => {
		if (!sourceTextCache.has(rel)) sourceTextCache.set(rel, await readText(sourcePath(rel)).catch(() => ""));
		return sourceTextCache.get(rel);
	};

	for (const viewport of VIEWPORT_SPECS) {
		const sourceOk = (
			await Promise.all(
				viewport.sources.map(
					async (rel) => (await exists(sourcePath(rel))) && (await sourceText(rel)).length > 0,
				),
			)
		).every(Boolean);
		const compiledMarkers = viewport.markers.filter((marker) => compiledText.includes(marker));
		const ok = sourceOk && compiledMarkers.length === viewport.markers.length;
		const evidence = {
			id: viewport.id,
			width: viewport.width,
			height: viewport.height,
			verification: "static-route-contract",
			sourcePaths: viewport.sources,
			compiledMarkers,
			screenshot: null,
		};
		report.viewports.push({ ...evidence, status: ok ? "PASS" : "FAIL" });
		addCheck(
			`viewport:${viewport.id}`,
			ok ? "PASS" : "FAIL",
			ok
				? `${viewport.width}x${viewport.height} route source and compiled markers verified; no GUI launched`
				: "viewport source or compiled route marker missing",
			evidence,
		);
	}

	await checkExtensionLockContract(sourceText, compiledText);

	const skillPaths = [
		...["main", "literature", "knowledge", "analysis", "review"].map(
			(id) => `packages/harness/agents/${id}.md`,
		),
		...["main-delegate", "main-deliver", "result-review"].map(
			(id) => `packages/harness/skills/${id}/SKILL.md`,
		),
	];
	const skillExistence = (await Promise.all(skillPaths.map((rel) => exists(sourcePath(rel))))).every(Boolean);
	const skillSourcePaths = ["packages/desktop/src/renderer/src/stores/settings.ts"];
	const skillSource = (await Promise.all(skillSourcePaths.map(sourceText))).join("\n");
	const skillOk =
		skillExistence &&
		skillSource.includes("getLoadedResources") &&
		compiledText.includes("getLoadedResources");
	addCheck(
		"skills-resource-contract",
		skillOk ? "PASS" : "FAIL",
		skillOk
			? `verified ${skillPaths.length} harness agent / skill definition files and loaded-resource projection`
			: "skill resource or loaded-resource contract is incomplete",
		{ paths: skillPaths, sourcePaths: skillSourcePaths },
	);

	const sourceContracts = [
		{
			id: "mcp-resource-contract",
			sourcePaths: [
				"packages/backend/src/session-engine/sdk.ts",
				"packages/backend/src/mcp/native-extension.ts",
				"packages/backend/src/mcp/policy-extension.ts",
				"packages/backend/src/services/session-construction.ts",
			],
			sourceMarkers: ["createMcpExtension", "createNativeMcpExtension", "createMcpPolicyExtension"],
			passDetail: "Pi 1.7 native MCP extension and policy extension are wired into main session construction",
			failDetail: "native MCP runtime contract is incomplete",
			extra: { runtime: "pi-native" },
		},
		{
			id: "connector-readonly-contract",
			sourcePaths: [
				"packages/backend/src/institutional/status.ts",
				"packages/backend/src/zotero/service.ts",
				"packages/shared/src/research-skill-sources.json",
			],
			sourceMarkers: ["protocolsio-integration"],
			requireAllSources: true,
			passDetail: "Institutional/Zotero/Protocols.io connector sources and declarations are present",
			failDetail: "connector source declaration is incomplete",
			extra: { markers: ["protocolsio-integration"] },
		},
		{
			id: "memory-resource-contract",
			sourcePaths: [
				"packages/desktop/src/renderer/src/v2/knowledge/use-memory-layer.ts",
				"packages/backend/src/memory/store.ts",
				"packages/backend/src/memory/promote.ts",
				"packages/backend/src/extensions/memory-receipts.ts",
				"packages/desktop/src/main/ipc/memory.ts",
			],
			eitherMarkers: ["registerMemoryIpc", "memoryEntries", "memoryFindBySource"],
			requireAllSources: true,
			passDetail: "memory layer, backend store and pi-core memory receipts are represented in the build",
			failDetail: "memory UI/backend contract is incomplete",
		},
		{
			id: "result-redline-contract",
			sourcePaths: [
				"packages/harness/src/deliver-files/review-gate.ts",
				"packages/shared/src/transcript/run-inspector.ts",
			],
			sourceMarkers: ["checkReviewViaPiBots", "publication"],
			compiledMarkers: ["publication", "evidence"],
			requireAllSources: true,
			passDetail: "review-gate and publication/evidence redline source and renderer projection are present",
			failDetail: "result redline source or compiled projection is incomplete",
			extra: { markers: ["checkReviewViaPiBots", "publication", "evidence"] },
		},
	];
	for (const spec of sourceContracts) {
		const text = (await Promise.all(spec.sourcePaths.map(sourceText))).join("\n");
		const allPresent =
			!spec.requireAllSources || spec.sourcePaths.every((rel) => (sourceTextCache.get(rel)?.length ?? 0) > 0);
		const ok =
			allPresent &&
			(spec.sourceMarkers ?? []).every((m) => text.includes(m)) &&
			(spec.compiledMarkers ?? []).every((m) => compiledText.includes(m)) &&
			(spec.eitherMarkers ?? []).every((m) => text.includes(m) || compiledText.includes(m));
		addCheck(spec.id, ok ? "PASS" : "FAIL", ok ? spec.passDetail : spec.failDetail, {
			sourcePaths: spec.sourcePaths,
			...(spec.extra ?? {}),
		});
	}

	const failCount = report.checks.filter((item) => item.status === "FAIL").length;
	report.status = failCount === 0 ? "PASS" : "FAIL";
	report.completedAt = new Date().toISOString();
	report.summary = {
		pass: report.checks.filter((item) => item.status === "PASS").length,
		notRun: report.checks.filter((item) => item.status === "NOT_RUN").length,
		fail: failCount,
		viewportCount: report.viewports.length,
	};
	await mkdir(dirname(reportPath), { recursive: true });
	await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
	console.log(JSON.stringify(report, null, 2));
	if (report.status !== "PASS") process.exitCode = 1;
}

await run();
