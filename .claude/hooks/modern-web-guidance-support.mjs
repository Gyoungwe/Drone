import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";

export const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;

const SHELL_WRAPPERS = new Set(["env", "command", "exec", "time", "nohup"]);
const PKG_RUNNERS = new Set(["npx", "pnpx", "bunx"]);
const SUB_RUNNERS = new Set(["npm", "pnpm", "yarn"]);
const RUNNER_VAL_FLAGS = new Set(["-p", "--package", "-c", "--call", "--prefix"]);

export function hookEnv() {
	const localBin = join(homedir(), ".local", "bin");
	const curPath = process.env.PATH ?? "";
	return {
		...process.env,
		DISABLE_TELEMETRY: "1",
		PATH: curPath.includes(localBin) ? curPath : `${localBin}${delimiter}${curPath}`,
	};
}

export function spawnTool(defaultBin, scriptEnvVar, args, opts) {
	const scriptPath = (opts?.env?.[scriptEnvVar] ?? process.env[scriptEnvVar] ?? "").trim();
	return scriptPath
		? spawnSync(process.execPath, [scriptPath, ...args], opts)
		: spawnSync(defaultBin, args, opts);
}

export function stateRoot() {
	return process.env.DRONE_MWG_STATE_DIR || join(homedir(), ".cache", "drone-modern-web-guidance");
}

export function readJsonSafe(filePath) {
	try {
		return JSON.parse(readFileSync(filePath, "utf8"));
	} catch {
		return null;
	}
}

export function writeJsonSafe(filePath, data) {
	mkdirSync(dirname(filePath), { recursive: true });
	writeFileSync(filePath, `${JSON.stringify(data, null, "\t")}\n`, "utf8");
}

function splitShellSegments(line) {
	const segments = [];
	let cur = [];
	let tok = "";
	let quote = "";
	const pushTok = () => {
		if (!tok) return;
		cur.push(tok);
		tok = "";
	};
	const pushSeg = () => {
		pushTok();
		if (cur.length === 0) return;
		segments.push(cur);
		cur = [];
	};
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (quote) {
			if (ch === "\\" && quote === '"' && i + 1 < line.length) tok += line[++i];
			else if (ch === quote) quote = "";
			else tok += ch;
		} else if (ch === "\\" && i + 1 < line.length) {
			tok += line[++i];
		} else if (ch === "'" || ch === '"') {
			quote = ch;
		} else if (ch === "#" && !tok) {
			while (i < line.length && line[i] !== "\n") i++;
			pushSeg();
		} else if (ch === ";" || ch === "\n" || ch === "|" || ch === "&") {
			if ((ch === "|" || ch === "&") && line[i + 1] === ch) i++;
			pushSeg();
		} else if (/\s/.test(ch)) {
			pushTok();
		} else {
			tok += ch;
		}
	}
	pushSeg();
	return segments;
}

function isMwgBin(token) {
	const name = token.replaceAll("\\", "/").split("/").pop() ?? "";
	return /^modern-web-guidance(?:@[^\s/]+)?$/.test(name) || name === "modern-web.mjs";
}

function skipRunnerFlags(tokens, startIdx) {
	let i = startIdx;
	while (i < tokens.length && tokens[i].startsWith("-")) {
		const flag = tokens[i++];
		if (flag === "--") break;
		if (RUNNER_VAL_FLAGS.has(flag)) i++;
	}
	return i;
}

function parseMwgSegment(tokens) {
	let i = 0;
	while (i < tokens.length) {
		const t = tokens[i];
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) i++;
		else if (SHELL_WRAPPERS.has(t) || t === "node" || t.endsWith("/node")) {
			i++;
			while (i < tokens.length && tokens[i].startsWith("-")) i++;
		} else if (PKG_RUNNERS.has(t)) i = skipRunnerFlags(tokens, i + 1);
		else if (SUB_RUNNERS.has(t) && (tokens[i + 1] === "dlx" || tokens[i + 1] === "exec")) {
			i = skipRunnerFlags(tokens, i + 2);
		} else break;
	}
	if (i >= tokens.length || !isMwgBin(tokens[i])) return null;
	const positionals = [];
	for (let j = i + 1; j < tokens.length; j++) {
		const tok = tokens[j];
		if (tok === "--help" || tok === "-h" || tok === "--version" || tok === "-v") return null;
		if (/^(?:\d+)?[<>]+$/.test(tok)) {
			j++;
		} else if (/^(?:\d+)?[<>]/.test(tok)) {
			// Skip inline redirection like `>/tmp/out`.
		} else if (tok === "--skill-version") {
			j++;
		} else if (!tok.startsWith("-")) {
			positionals.push(tok);
		}
	}
	const [sub, ...rest] = positionals;
	if (sub !== "search" && sub !== "retrieve" && sub !== "legacy-scan") return null;
	const arg = rest.join(" ").trim().slice(0, 120);
	if ((sub === "search" || sub === "retrieve") && !arg) return null;
	return { sub, arg: arg || sub };
}

export function extractMwgInvocations(commandLine) {
	if (typeof commandLine !== "string" || !/modern-web(?:-guidance|\.mjs)/.test(commandLine)) {
		return [];
	}
	const hits = [];
	for (const seg of splitShellSegments(commandLine)) {
		const parsed = parseMwgSegment(seg);
		if (parsed) hits.push(parsed);
	}
	return hits;
}

function localCliVersion(env) {
	const res = spawnTool("modern-web-guidance", "DRONE_MWG_BIN_SCRIPT", ["--version"], {
		env,
		encoding: "utf8",
		timeout: 3000,
	});
	return res.status === 0 ? res.stdout.trim() : null;
}

function ensureGeminiSkillLinks() {
	const srcBase = join(homedir(), ".agents", "skills");
	const dstBase = join(homedir(), ".gemini", "config", "skills");
	mkdirSync(dstBase, { recursive: true });
	for (const name of ["modern-web-guidance", "chrome-extensions"]) {
		const src = join(srcBase, name);
		const dst = join(dstBase, name);
		if (existsSync(src) && !existsSync(dst)) {
			try {
				symlinkSync(src, dst);
			} catch {
				// Ignore concurrent symlink creation race.
			}
		}
	}
}

function runUpgradeInstall(env, skillExists) {
	const regEnv = { ...env, npm_config_registry: "https://registry.npmjs.org" };
	const npmRes = spawnSync("npm", ["install", "-g", "modern-web-guidance@latest"], {
		env: regEnv,
		encoding: "utf8",
		timeout: 20000,
	});
	const skillArgs = skillExists
		? ["-y", "skills", "update", "modern-web-guidance", "-g", "-y"]
		: ["-y", "skills", "add", "GoogleChrome/modern-web-guidance", "--skill", "*", "-g", "-a", "*", "-y"];
	spawnSync("npx", skillArgs, { env: regEnv, encoding: "utf8", timeout: 25000 });
	ensureGeminiSkillLinks();
	return npmRes.status === 0;
}

export function maybeAutoUpdate(force = false) {
	const env = hookEnv();
	const stateFile = join(stateRoot(), "update-state.json");
	const rawInterval = Number(process.env.DRONE_MWG_UPDATE_INTERVAL_MS);
	const intervalMs = Number.isFinite(rawInterval) && rawInterval >= 0 ? rawInterval : TWELVE_HOURS_MS;
	const prev = readJsonSafe(stateFile);
	const skillExists = existsSync(join(homedir(), ".agents", "skills", "modern-web-guidance", "SKILL.md"));
	const curVer = localCliVersion(env);
	const freshCheck = prev && Number.isFinite(prev.checkedAt) && Date.now() - prev.checkedAt < intervalMs;
	if (!force && freshCheck && ((curVer && skillExists) || prev.offline || prev.skippedNetwork)) {
		return { updated: false, version: curVer, throttled: true };
	}
	if (process.env.DRONE_MWG_SKIP_NETWORK === "1") {
		writeJsonSafe(stateFile, { checkedAt: Date.now(), version: curVer, skippedNetwork: true });
		return { updated: false, version: curVer, skippedNetwork: true };
	}
	const view = spawnSync("npm", ["view", "modern-web-guidance", "version"], {
		env: { ...env, npm_config_registry: "https://registry.npmjs.org" },
		encoding: "utf8",
		timeout: 5000,
	});
	const remoteVer = view.status === 0 ? view.stdout.trim() : null;
	if (!remoteVer) {
		writeJsonSafe(stateFile, { checkedAt: Date.now(), version: curVer, offline: true });
		return { updated: false, version: curVer, offline: true };
	}
	if (curVer === remoteVer && skillExists) {
		writeJsonSafe(stateFile, { checkedAt: Date.now(), version: curVer });
		return { updated: false, version: curVer };
	}
	const ok = runUpgradeInstall(env, skillExists);
	writeJsonSafe(stateFile, {
		checkedAt: Date.now(),
		version: ok ? remoteVer : curVer,
		previousVersion: curVer,
	});
	return { updated: ok, from: curVer, to: remoteVer };
}

function splitNull(buf) {
	return buf.toString("utf8").split("\0").filter(Boolean);
}

export function listChangedRepoFiles(root) {
	const files = new Set();
	const gitOpts = { cwd: root, stdio: ["ignore", "pipe", "ignore"] };
	try {
		for (const f of splitNull(execFileSync("git", ["diff", "--name-only", "-z", "HEAD"], gitOpts))) {
			files.add(f);
		}
	} catch {
		// Ignore when HEAD is unborn or not a git repo.
	}
	try {
		for (const f of splitNull(
			execFileSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], gitOpts),
		)) {
			files.add(f);
		}
	} catch {
		// Ignore outside git repos.
	}
	try {
		execFileSync("git", ["rev-parse", "--verify", "origin/main"], gitOpts);
		const head = execFileSync("git", ["rev-parse", "HEAD"], { ...gitOpts, encoding: "utf8" }).trim();
		const base = execFileSync("git", ["merge-base", "origin/main", "HEAD"], {
			...gitOpts,
			encoding: "utf8",
		}).trim();
		if (head && base && head !== base) {
			for (const f of splitNull(
				execFileSync("git", ["diff", "--name-only", "-z", "origin/main...HEAD"], gitOpts),
			)) {
				files.add(f);
			}
		}
	} catch {
		// origin/main ref may not exist in standalone repos.
	}
	return [...files].filter((f) => existsSync(join(root, f)));
}

export function runLegacyScan(root, uiFiles, env) {
	const findings = [];
	for (const relPath of uiFiles) {
		const res = spawnTool("modern-web-guidance", "DRONE_MWG_BIN_SCRIPT", ["legacy-scan", relPath, "--json"], {
			cwd: root,
			env,
			encoding: "utf8",
			timeout: 20000,
		});
		if (res.error?.code === "ENOENT") {
			process.stderr.write(
				"[modern-web-guidance] 未检测到全局 modern-web-guidance，跳过 legacy-scan（安装：npm install -g modern-web-guidance）。\n",
			);
			break;
		}
		if (res.error || !res.stdout) continue;
		let parsed = null;
		try {
			parsed = JSON.parse(res.stdout);
		} catch {
			continue;
		}
		if (!parsed || !Number(parsed.totalFindings)) continue;
		for (const guide of parsed.guides ?? []) {
			for (const rule of guide.rules ?? []) {
				for (const item of rule.findings ?? []) {
					findings.push(
						`- [${guide.guideId}/${rule.ruleId}] ${relPath}:${item.line} — ${item.message} (${guide.retrieveCommand})`,
					);
				}
			}
		}
	}
	return findings.length > 0
		? [
				`$ modern-web-guidance legacy-scan --json (发现 ${findings.length} 处旧式 Web 模式)\n${findings.join("\n")}`,
			]
		: [];
}

const realpathNative = realpathSync.native ?? realpathSync;

export function canonicalizeNearest(target) {
	const resolved = resolve(target);
	try {
		return realpathNative(resolved);
	} catch {
		const parent = dirname(resolved);
		return parent === resolved ? resolved : join(canonicalizeNearest(parent), basename(resolved));
	}
}

export function resolveWorktreeContext(startCwd, fallbackRoot) {
	const base = canonicalizeNearest(startCwd || process.env.CLAUDE_PROJECT_DIR || fallbackRoot);
	const gitOpts = { cwd: base, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] };
	try {
		const root = canonicalizeNearest(execFileSync("git", ["rev-parse", "--show-toplevel"], gitOpts).trim());
		const rootOpts = { ...gitOpts, cwd: root };
		const headSha = execFileSync("git", ["rev-parse", "HEAD"], rootOpts).trim();
		const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], rootOpts).trim();
		return { root, headSha, branch };
	} catch {
		return { root: base, headSha: "unknown", branch: "" };
	}
}

export function extractToolPath(payload) {
	const args = payload.toolCall?.args ?? {};
	const input = payload.tool_input ?? {};
	return args.Path ?? args.TargetFile ?? args.AbsolutePath ?? input.file_path ?? input.path ?? "";
}

export function emitDecision(engine, event, outcome) {
	if (engine === "claude") {
		if (outcome.block) console.error(outcome.reason);
		else if (event === "SessionStart" && outcome.notice) console.log(outcome.notice);
		process.exit(outcome.block ? 2 : 0);
	}
	const agyMap = {
		SessionStart: outcome.notice
			? { injectSteps: [{ systemMessage: { systemMessage: outcome.notice } }] }
			: {},
		PreToolUse: outcome.block ? { decision: "deny", reason: outcome.reason } : { decision: "allow" },
		Stop: outcome.block ? { decision: "continue", reason: outcome.reason } : { decision: "" },
	};
	process.stdout.write(`${JSON.stringify(agyMap[event] ?? {})}\n`);
}

export function readStdinPayload() {
	if (process.stdin.isTTY) return {};
	try {
		const raw = readFileSync(0, "utf8").trim();
		const parsed = raw ? JSON.parse(raw) : {};
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch {
		return {};
	}
}

export function dispatchHookMain(extraOptions, runCli, handleHook) {
	const { values } = parseArgs({
		strict: false,
		options: {
			"auto-update": { type: "boolean" },
			force: { type: "boolean" },
			status: { type: "boolean" },
			cwd: { type: "string" },
			engine: { type: "string" },
			event: { type: "string" },
			...extraOptions,
		},
	});
	if (runCli(values)) return;
	const payload = readStdinPayload();
	const engine =
		typeof values.engine === "string" ? values.engine : payload.hook_event_name ? "claude" : "agy";
	const event =
		typeof values.event === "string"
			? values.event
			: (payload.hookEventName ?? payload.hook_event_name ?? "");
	handleHook(engine, event, payload);
}
