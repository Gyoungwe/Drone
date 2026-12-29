#!/usr/bin/env node
/**
 * Permanent static CI guardrail for tool, skill, bot, playbook & event-bus reachability (Item #690).
 * Works in standalone Drone-only mode (CI) and dual-repo mode (when `drone-plugins` is present or passed).
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import process from "node:process";
import { isMainModule } from "./is-main-module.mjs";
import {
	ALL_FAM_RE,
	CHILD_ONLY_DIRECT,
	CROSS_REPO_DRONE,
	DRONE_FAM_RE,
	EXEMPT_INTERNAL_DEFERRED,
	GHOST_TOOLS,
	INTENTIONAL_UNPAIRED_EVENTS,
	MAX_SKILL_BYTES,
	PI_BUILTINS,
	READONLY_BOTS,
	readDomainIds,
	STAGE2_KNOWN_BROKEN_EVENTS_TODO,
	scanEvents,
	scanTools,
	walk,
} from "./lib/reachability-scan.mjs";

function checkSkills(skillFiles, { droneRoot, domains, knownTools, hasPlugins, errors }) {
	const knownSkills = new Set();
	const texts = [];
	const fam = hasPlugins ? ALL_FAM_RE : DRONE_FAM_RE;
	for (const file of skillFiles) {
		const txt = readFileSync(file, "utf8");
		const rel = relative(droneRoot, file);
		texts.push(txt);
		if (Buffer.byteLength(txt, "utf8") > MAX_SKILL_BYTES)
			errors.push(`[R1-size] ${rel} > ${MAX_SKILL_BYTES}B`);
		const fm = txt.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
		const name = fm.match(/^\s*name:\s*(\S+)/m)?.[1]?.replaceAll(/^["']|["']$/g, "");
		const domain = fm.match(/^\s*domain:\s*(\S+)/m)?.[1]?.replaceAll(/^["']|["']$/g, "");
		if (name) knownSkills.add(name);
		if (!domain) errors.push(`[R1-missing-domain] ${rel}: missing metadata.domain`);
		else if (!domains.has(domain)) errors.push(`[R1-bad-domain] ${rel}: unknown domain "${domain}"`);
		for (const m of txt.matchAll(/`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`/g)) {
			const ref = m[1];
			if (GHOST_TOOLS.has(ref)) errors.push(`[R2-ghost-tool] ${rel}: deleted ghost tool \`${ref}\``);
			else if (
				!ref.startsWith("desktop_") &&
				!/p_value|fold_change/.test(ref) &&
				fam.test(ref) &&
				!knownTools.has(ref)
			)
				errors.push(`[R2-ghost-tool] ${rel}: unknown tool \`${ref}\``);
		}
	}
	return { knownSkills, joinedSkills: texts.join("\n") };
}

function checkPlaybooksAndAgents(droneRoot, { knownSkills, knownTools, tools, hasPlugins, errors }) {
	const delFile = join(droneRoot, "packages/harness/skills/main-delegate/SKILL.md");
	if (existsSync(delFile)) {
		const delTxt = readFileSync(delFile, "utf8");
		const step2 = delTxt.match(/^2\..*$/m)?.[0] ?? "";
		const playbooks = new Set([
			...[
				...step2.matchAll(/`(?:(?:analysis|review|literature|knowledge):\s*)?([a-z0-9]+(?:-[a-z0-9]+)+)`/g),
			].map((m) => m[1]),
			...[
				...delTxt.matchAll(/`(?:analysis|review|literature|knowledge):\s*([a-z0-9]+(?:-[a-z0-9]+)+)`/g),
			].map((m) => m[1]),
		]);
		for (const pb of playbooks)
			if (!knownSkills.has(pb)) errors.push(`[R2-ghost-playbook] main-delegate: unknown "${pb}"`);
	}
	const dispFile = join(droneRoot, "packages/harness/src/router/bot-dispatch.ts");
	if (existsSync(dispFile)) {
		const pat =
			/playbook:\s*["']([a-z0-9-]+)["']|["'](?:analysis|review|literature|knowledge)\/([a-z0-9-]+)["']|formatSuggestion\(\s*["'][^"']+["']\s*,\s*["']([a-z0-9-]+)["']/g;
		for (const m of readFileSync(dispFile, "utf8").matchAll(pat)) {
			const pb = m[1] ?? m[2] ?? m[3];
			if (!knownSkills.has(pb)) errors.push(`[R2-ghost-playbook] bot-dispatch.ts: unknown "${pb}"`);
		}
	}
	let mainTools = new Set();
	for (const file of walk(join(droneRoot, "packages/harness/agents")).filter((f) => f.endsWith(".md"))) {
		const txt = readFileSync(file, "utf8");
		const rel = relative(droneRoot, file);
		const id = txt.match(/^id:\s*(\S+)/m)?.[1];
		const parseList = (k) =>
			(txt.match(new RegExp(`^${k}:\\s*\\[([^\\]]*)\\]`, "m"))?.[1] ?? "")
				.split(",")
				.map((s) => s.trim().replaceAll(/^["']|["']$/g, ""))
				.filter(Boolean);
		const listed = parseList("tools");
		if (id === "main") mainTools = new Set(listed);
		for (const s of parseList("skills"))
			if (!knownSkills.has(s)) errors.push(`[R2-ghost-skill] ${rel}: unknown "${s}"`);
		for (const t of listed) {
			if (GHOST_TOOLS.has(t)) errors.push(`[R3-ghost-tool] ${rel}: deleted ghost tool "${t}"`);
			else if (READONLY_BOTS.has(id) && t === "subagent")
				errors.push(`[R3-ro-mismatch] ${rel}: readonly lists "subagent"`);
			else if (hasPlugins && !knownTools.has(t)) errors.push(`[R3-ghost-tool] ${rel}: unknown tool "${t}"`);
			else if (READONLY_BOTS.has(id) && !CHILD_ONLY_DIRECT.has(t) && tools.has(t) && !tools.get(t)?.readonly)
				errors.push(`[R3-ro-mismatch] ${rel}: readonly bot lists non-readonly "${t}"`);
		}
	}
	return mainTools;
}

const MAIN_GUARD_LIST_NAMES = [
	"MAIN_CORE_HARNESS_TOOLS",
	"MAIN_SESSION_DEFERRED_TOOLS",
	"MAIN_SESSION_RETIRED_TOOLS",
	"MAIN_SESSION_CHILD_ONLY_DIRECT_TOOLS",
];

function parseMainGuardTools(src) {
	const out = new Set();
	for (const listName of MAIN_GUARD_LIST_NAMES) {
		const m = src.match(
			new RegExp(`\\b${listName}\\b[^=]*=\\s*(?:new\\s+Set\\s*\\()?\\s*\\[([\\s\\S]*?)\\]`),
		);
		if (!m) continue;
		for (const item of m[1].matchAll(/["']([a-z][a-z0-9_]*)["']/g)) out.add(item[1]);
	}
	return out;
}

export function runReachabilityCheck({ droneRoot, pluginsRoot } = {}) {
	const root = resolve(droneRoot ?? process.cwd());
	const hasPlugins = Boolean(pluginsRoot && existsSync(join(resolve(pluginsRoot), "packages")));
	const roots = hasPlugins ? [root, resolve(pluginsRoot)] : [root];
	const errors = [];
	const domains = readDomainIds(root);
	const tools = scanTools(roots);
	const knownTools = new Set([...PI_BUILTINS, ...tools.keys()]);
	const skillFiles = [
		...walk(join(root, "packages/harness/skills")),
		...(hasPlugins ? walk(join(resolve(pluginsRoot), "packages")) : []),
	].filter((f) => basename(f) === "SKILL.md");
	const { knownSkills, joinedSkills } = checkSkills(skillFiles, {
		droneRoot: root,
		domains,
		knownTools,
		hasPlugins,
		errors,
	});
	const mainTools = checkPlaybooksAndAgents(root, { knownSkills, knownTools, tools, hasPlugins, errors });
	const cmSrc = readFileSync(
		join(root, "packages/backend/src/services/session-codemode-and-tools.ts"),
		"utf8",
	);
	const mainGuards = parseMainGuardTools(cmSrc);
	for (const [name, info] of tools) {
		if (
			info.exposure === "direct" &&
			!mainTools.has(name) &&
			!mainGuards.has(name) &&
			!CHILD_ONLY_DIRECT.has(name)
		)
			errors.push(`[R4-dead-direct] ${name} (${relative(root, info.file)}) is direct but unguarded in main`);
	}
	const { emits, ons } = scanEvents(roots);
	for (const topic of new Set([...emits.keys(), ...ons.keys()])) {
		if (!hasPlugins && (!topic.startsWith("drone:") || CROSS_REPO_DRONE.has(topic))) continue;
		if (INTENTIONAL_UNPAIRED_EVENTS.has(topic) || STAGE2_KNOWN_BROKEN_EVENTS_TODO.has(topic)) continue;
		if (!emits.has(topic)) errors.push(`[R5-dead-listener] ${topic} has on() but 0 emit()`);
		if (!ons.has(topic)) errors.push(`[R5-orphan-emitter] ${topic} has emit() but 0 on()`);
	}
	for (const [name, info] of tools) {
		if (
			info.exposure === "deferred" &&
			!info.domain &&
			!new RegExp(`\\b${name}\\b`).test(joinedSkills) &&
			!EXEMPT_INTERNAL_DEFERRED.has(name)
		)
			errors.push(`[R6-orphan-deferred] ${name} has no domain.* namespace and 0 SKILL.md references`);
	}
	return {
		mode: hasPlugins ? "dual-repo" : "standalone",
		toolCount: tools.size,
		skillCount: skillFiles.length,
		errors,
	};
}

if (isMainModule(import.meta.url)) {
	const droneRoot = resolve(process.argv[2] ?? process.cwd());
	const defPlugins = join(droneRoot, "../drone-plugins");
	const pluginsRoot = process.argv[3]
		? resolve(process.argv[3])
		: existsSync(join(defPlugins, "packages/pi-bots"))
			? defPlugins
			: undefined;
	const res = runReachabilityCheck({ droneRoot, pluginsRoot });
	for (const e of res.errors) console.error(e);
	console.log(
		`check-tool-skill-reachability (${res.mode}): ${res.toolCount} tools, ${res.skillCount} skills, ${res.errors.length} issue(s)`,
	);
	if (res.errors.length) process.exitCode = 1;
}
