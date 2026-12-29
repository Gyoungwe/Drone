import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const MAX_SKILL_BYTES = 3072;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "out", "coverage", "test", "tests", "__tests__"]);
export const PI_BUILTINS = new Set(
	"read write edit bash grep find ls tool_search codemode apply_patch".split(" "),
);
export const CHILD_ONLY_DIRECT = new Set(["bot_report"]);
export const READONLY_BOTS = new Set(["review", "literature", "knowledge"]);
export const GHOST_TOOLS = new Set(["contact_supervisor"]);
export const DRONE_FAM_RE = /^(?:slide|harness|channel|deliver|capability|compute|citations|dataset|drone)_/;
export const ALL_FAM_RE =
	/^(?:research|knowledge|evidence|analysis|discovery|inquiry|experiment|provenance|studio|slide|bot|item|channel|harness|compute|bio|ssh|task|omics|literature|citation|citations|dataset|web|fetch|connector|deliver|capability|memory|ask|subagent|workbench|drone)_/;
export const CROSS_REPO_DRONE = new Set(["drone:literature/lookup-text/v1", "drone:memory-conflict/v1"]);
// Documented optional extension hooks / intentional one-way broadcasts (including `pi-lab-tools:task.remote/v1`,
// which falls back transparently to registered `ssh_hosts` with `executionMode: "direct_ssh"` and `remote-policy/v1`).
export const INTENTIONAL_UNPAIRED_EVENTS = new Set(
	`drone:capability-index/contribute/v1 drone:files-delivered/v1 drone:harness/turn-gate-policy/v1 drone:memory-ledger-changed/v1 drone:permission.mode/v1 drone:permission.state/v1 pi-bots:plan.human-confirm/v1 pi-bots:bot.message/v1 pi-bots:bot.receipt/v1 pi-bots:budget.soft_limit/v1 pi-bots:handoff-recorded/v1 pi-core:journal.reconciled pi-core:memory.activity.v1 pi-core:memory.changed pi-core:memory.groom.preview pi-evidence:capture/v1 pi-knowledge:credential pi-knowledge:host.context-evicted pi-knowledge:read pi-lab-tools:ssh-download/v1 pi-lab-tools:ssh-upload/v1 pi-lab-tools:task.remote/v1 pi-research:host.context-evicted pi-research:read`.split(
		" ",
	),
);
export const EXEMPT_INTERNAL_DEFERRED = new Set(
	`harness_inspect harness_propose_edit harness_apply_override harness_reset harness_recall read_tool_output channel_subscribe channel_unsubscribe channel_post channel_list item_open item_update item_note item_close item_list item_show bot_wait bot_propose bot_send bot_reply subagent_control handoff_candidates workbench_status compute_rerun compute_sandbox_run capability_acquire studio_check studio_verify studio_import studio_distill_skill research_plan ui_inspect_customization ui_propose_customization`.split(
		" ",
	),
);

const isCode = (f) => /\.(?:ts|tsx|mjs|js)$/.test(f) && !/\.(?:test|spec|d)\./.test(f);
const pkgKey = (f) => f.match(/packages[\\/]([^\\/]+)/)?.[1] ?? "";

export function walk(dir, out = []) {
	if (!existsSync(dir)) return out;
	for (const entry of readdirSync(dir)) {
		if (SKIP_DIRS.has(entry)) continue;
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) walk(full, out);
		else out.push(full);
	}
	return out;
}

export function readDomainIds(droneRoot) {
	const txt = readFileSync(join(droneRoot, "packages/contracts/src/router/domains.ts"), "utf8");
	return new Set([...txt.matchAll(/\{\s*id:\s*"([^"]+)"/g)].map((m) => m[1]));
}

export function scanTools(roots) {
	const files = roots.flatMap((r) => walk(join(r, "packages")).filter(isCode));
	const toolConsts = new Map();
	const nsConsts = new Map();
	const roFiles = new Set();
	const pkgDef = new Set();
	const pkgDom = new Map();
	for (const f of files) {
		const txt = readFileSync(f, "utf8");
		const pkg = pkgKey(f);
		for (const m of txt.matchAll(/\b([A-Z][A-Z0-9_]*TOOL[A-Z0-9_]*)\s*=\s*["']([a-z][a-z0-9_]+)["']/g))
			toolConsts.set(m[1], m[2]);
		for (const m of txt.matchAll(
			/\b([A-Z][A-Z0-9_]*NAMESPACE[A-Z0-9_]*)\s*=\s*\{[^}]*name:\s*["']domain\.([a-z0-9-]+)["']/g,
		))
			nsConsts.set(m[1], m[2]);
		if (/(?:tool-meta|domain-meta|shared)\.[tj]s$/.test(f) && txt.includes('exposure: "deferred"'))
			pkgDef.add(pkg);
		const pDom = txt.match(/name:\s*["']domain\.([a-z0-9-]+)["']/)?.[1];
		if (pDom && !pkgDom.has(pkg)) pkgDom.set(pkg, pDom);
		if (f.includes(".readonly.")) {
			roFiles.add(f);
			for (const m of txt.matchAll(/from\s+["'](\.[^"']+)["']/g)) {
				const base = resolve(dirname(f), m[1].replace(/\.js$/, ""));
				for (const candidate of [base, `${base}.ts`, `${base}.js`, `${base}.mjs`, join(base, "index.ts")])
					if (existsSync(candidate)) roFiles.add(candidate);
			}
		}
	}
	const tools = new Map();
	const pat =
		/(?:\bname:\s*(?:["']([a-z][a-z0-9_]+)["']|([A-Z][A-Z0-9_]*TOOL[A-Z0-9_]*))|(?:\bname\s*=\s*|\bname\s*\?\?\s*)["']([a-z][a-z0-9_]+)["'])[\s\S]{0,2500}?(?:parameters|execute|inputSchema|schema|handler)/g;
	const nextToolRe =
		/(?:\r?\nexport\s+(?:async\s+)?function\b|\bname:\s*(?:["'](?!domain\.)[a-z]|[A-Z][A-Z0-9_]*TOOL))/;
	for (const f of files) {
		const txt = readFileSync(f, "utf8");
		if (!/registerTool|ToolDefinition|_SPEC|toolMeta|makeTool|read-tools|-tool\./.test(txt + f)) continue;
		const isRoFile = roFiles.has(f) || /(?:\.readonly\.|tools-readonly|read-tools|readonly-tool)/.test(f);
		const pkg = pkgKey(f);
		for (const m of txt.matchAll(pat)) {
			const name = m[1] ?? toolConsts.get(m[2]) ?? m[3];
			if (!name) continue;
			const start = m.index ?? 0;
			const rest = txt.slice(start + m[0].length, start + 2500);
			const nextIdx = rest.search(nextToolRe);
			const win = m[0] + (nextIdx >= 0 ? rest.slice(0, nextIdx) : rest);
			const exp =
				win.match(/\bexposure:\s*["']([a-z-]+)["']/)?.[1] ??
				(txt.includes('exposure: "deferred"') || pkgDef.has(pkg) ? "deferred" : "direct");
			const nsRef = win.match(/\bnamespace:\s*([A-Z][A-Z0-9_]+)/)?.[1];
			const dom =
				win.match(/domain\.([a-z0-9-]+)/)?.[1] ??
				(nsRef ? nsConsts.get(nsRef) : undefined) ??
				txt.match(/name:\s*["']domain\.([a-z0-9-]+)["']/)?.[1] ??
				(pkg.startsWith("pi-") ? pkgDom.get(pkg) : undefined);
			const ro =
				isRoFile && !/\breadOnlyHint:\s*false\b|\bannotations:\s*(?:write\b|\{\s*\.\.\.write\b)/.test(win);
			const prev = tools.get(name);
			tools.set(name, {
				file: f,
				exposure: exp,
				domain: dom ?? prev?.domain,
				readonly: ro || prev?.readonly,
			});
		}
	}
	return tools;
}

export function scanEvents(roots) {
	const files = roots.flatMap((r) => walk(join(r, "packages")).filter(isCode));
	const consts = new Map();
	const emits = new Map();
	const ons = new Map();
	const objRefs = [];
	for (const f of files) {
		const txt = readFileSync(f, "utf8");
		for (const m of txt.matchAll(/\b([A-Z][A-Z0-9_]+)\s*=\s*["']((?:pi-[a-z-]+|drone):[a-z0-9_./:-]+)["']/g))
			consts.set(m[1], m[2]);
		for (const obj of txt.matchAll(/\b([A-Z][A-Z0-9_]+)\s*=\s*(?:Object\.freeze\s*\(\s*)?\{([\s\S]*?)\}/g)) {
			for (const prop of obj[2].matchAll(
				/\b([a-zA-Z0-9_]+)\s*:\s*(?:["']((?:pi-[a-z-]+|drone):[a-z0-9_./:-]+)["']|([A-Z][A-Z0-9_]+))/g,
			)) {
				if (prop[2]) consts.set(`${obj[1]}.${prop[1]}`, prop[2]);
				else if (prop[3]) objRefs.push([`${obj[1]}.${prop[1]}`, prop[3]]);
			}
		}
	}
	for (const [key, ref] of objRefs) {
		const resolved = consts.get(ref);
		if (resolved) consts.set(key, resolved);
	}
	for (const f of files) {
		const txt = readFileSync(f, "utf8");
		for (const m of txt.matchAll(/(?:events|bus|eventBus)\??\.(emit|on)(?:\?\.)?\(\s*([^,)\n]+)/g)) {
			const raw = m[2].trim();
			const topic = raw.match(/^["']((?:pi-[a-z-]+|drone):[^"']+)["']$/)?.[1] ?? consts.get(raw);
			if (!topic) continue;
			const target = m[1] === "emit" ? emits : ons;
			target.set(topic, [...(target.get(topic) ?? []), f]);
		}
		for (const m of txt.matchAll(/\brequest(?:Single|Many)(?:<[^()]+>)?\(\s*[^,]+,\s*([^,)\n]+)/g)) {
			const raw = m[1].trim();
			const topic = raw.match(/^["']((?:pi-[a-z-]+|drone):[^"']+)["']$/)?.[1] ?? consts.get(raw);
			if (!topic) continue;
			emits.set(topic, [...(emits.get(topic) ?? []), f]);
		}
	}
	return { emits, ons };
}
