#!/usr/bin/env node
import { globSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import ts from "typescript";
import { isMainModule } from "./is-main-module.mjs";

/** Empty after P6 PR-A; the runtime dependency allowlist must only shrink. */
export const trackedRuntimeDependencies = new Set();

/** Packages that must never be promoted to host runtime dependencies. */
export const optionalPluginPackages = new Set([
	"@gyoungwe/desktop-ui-pack",
	"@gyoungwe/pi-analysis",
	"@gyoungwe/pi-connectors",
	"@gyoungwe/pi-evidence",
	"@gyoungwe/pi-studio",
	"@gyoungwe/research-suite",
]);

export function inspectHostDependencies(packageJson, tracked = trackedRuntimeDependencies) {
	const dependencies = new Set(Object.keys(packageJson.dependencies ?? {}));
	const runtimeDomainDependencies = [...dependencies].filter((name) => tracked.has(name));
	const staleTrackedDependencies = [...tracked].filter((name) => !dependencies.has(name));
	const unexpectedRuntimeDomainDependencies = [...dependencies].filter(
		(name) => name.startsWith("@gyoungwe/pi-") && !tracked.has(name),
	);
	const optionalPluginRuntimeDependencies = [...dependencies].filter((name) =>
		optionalPluginPackages.has(name),
	);
	return {
		runtimeDomainDependencies,
		staleTrackedDependencies,
		unexpectedRuntimeDomainDependencies,
		optionalPluginRuntimeDependencies,
		ok:
			staleTrackedDependencies.length === 0 &&
			unexpectedRuntimeDomainDependencies.length === 0 &&
			optionalPluginRuntimeDependencies.length === 0,
	};
}

export function privateHarnessDependencies(manifest, workspaces) {
	const names = new Set();
	for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
		for (const [name, spec] of Object.entries(manifest[field] ?? {})) {
			names.add(name);
			const alias = /^npm:((?:@[^/]+\/)?[^@]+)/.exec(spec);
			if (alias) names.add(alias[1]);
		}
	}
	return workspaces.filter((pkg) => pkg.private && names.has(pkg.name)).map((pkg) => pkg.name);
}

async function checkHarnessDependencies(root) {
	const read = async (file) => JSON.parse(await readFile(new URL(file, root), "utf8"));
	const { workspaces } = await read("package.json");
	const paths = globSync(
		workspaces.map((dir) => `${dir}/package.json`),
		{ cwd: root },
	);
	const packages = await Promise.all(paths.map(read));
	const harness = packages.find((pkg) => pkg.name === harnessRoot);
	if (!harness) throw new Error("Missing drone-harness workspace");
	return privateHarnessDependencies(harness, packages).map(
		(name) => `harness depends on private workspace ${name}`,
	);
}

// Only existing root consumers may remain. Remove each path when its last import goes away.
const harnessRoot = "@gyoungwe/drone-harness";
const publicEntries = new Set(
	["contracts", "permissions", "extension"].map((entry) => `${harnessRoot}/${entry}`),
);
const rootConsumers = new Set([
	"extensions/harness-decision-bridge.ts",
	"extensions/harness-decision-parser.ts",
	"extensions/harness-model-settings.ts",
	"extensions/harness-vault-recall.ts",
	"session-engine/harness/memory-recall.ts",
	"session-engine/harness/memory.ts",
]);

function moduleSource(node) {
	if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
	if (ts.isExternalModuleReference(node)) return node.expression;
	if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
	if (
		ts.isCallExpression(node) &&
		(node.expression.kind === ts.SyntaxKind.ImportKeyword ||
			(ts.isIdentifier(node.expression) && node.expression.text === "require") ||
			(ts.isPropertyAccessExpression(node.expression) &&
				["require.resolve", "module.require", "import.meta.resolve"].includes(node.expression.getText())))
	)
		return node.arguments[0];
}

function modulePrefix(node, constants, seen = new Set()) {
	if (!node || seen.has(node)) return "";
	if (ts.isStringLiteralLike(node)) return node.text;
	if (ts.isIdentifier(node)) {
		seen.add(node);
		return modulePrefix(constants.get(node.text), constants, seen);
	}
	if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node))
		return modulePrefix(node.expression, constants, seen);
	if (ts.isTemplateExpression(node))
		return (
			node.head.text +
			node.templateSpans.map((s) => modulePrefix(s.expression, constants, seen) + s.literal.text).join("")
		);
	if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)
		return modulePrefix(node.left, constants, seen) + modulePrefix(node.right, constants, seen);
	return "";
}

export function harnessViolations(file, source, remaining = new Set()) {
	if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(file)) return [];
	const violations = [];
	const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
	const constants = new Map();
	function visit(node) {
		if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer)
			constants.set(node.name.text, node.initializer);
		const spec = moduleSource(node);
		if (spec) {
			const name = modulePrefix(spec, constants);
			if (name === harnessRoot && rootConsumers.has(file)) remaining.delete(file);
			else if (name === harnessRoot || (name.startsWith(`${harnessRoot}/`) && !publicEntries.has(name)))
				violations.push(`${file} imports ${name}`);
		}
		ts.forEachChild(node, visit);
	}
	visit(tree);
	return violations;
}

async function checkHarnessImports(dir) {
	const remaining = new Set(rootConsumers);
	const violations = [];
	for (const file of await readdir(dir, { recursive: true })) {
		if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
		const source = await readFile(new URL(file, dir), "utf8");
		violations.push(...harnessViolations(file.replaceAll("\\", "/"), source, remaining));
	}
	for (const path of remaining) violations.push(`remove stale harness allowance: ${path}`);
	return violations;
}

if (isMainModule(import.meta.url)) {
	const root = new URL("../", import.meta.url);
	const packageJson = JSON.parse(await readFile(new URL("packages/backend/package.json", root), "utf8"));
	const result = inspectHostDependencies(packageJson);
	const violations = await checkHarnessImports(new URL("packages/backend/src/", root));
	violations.push(...(await checkHarnessDependencies(root)));
	if (!result.ok || violations.length) {
		for (const message of violations) console.error(message);
		console.error("Host domain dependency policy failed:");
		for (const name of result.staleTrackedDependencies) console.error(`- stale tracked dependency: ${name}`);
		for (const name of result.unexpectedRuntimeDomainDependencies)
			console.error(`- untracked runtime domain dependency: ${name}`);
		for (const name of result.optionalPluginRuntimeDependencies)
			console.error(`- optional plugin must not be a host runtime dependency: ${name}`);
		process.exit(1);
	}
	console.log(
		JSON.stringify(
			{
				status: "PARTIAL",
				trackedRuntimeDependencies: result.runtimeDomainDependencies,
				message:
					"Checks backend dependencies, harness imports and private workspace dependencies of the harness.",
			},
			null,
			2,
		),
	);
}
