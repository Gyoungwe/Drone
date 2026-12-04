import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";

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
		PATH: curPath.includes(localBin) ? curPath : `${localBin}:${curPath}`,
	};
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
	const res = spawnSync("modern-web-guidance", ["--version"], { env, encoding: "utf8", timeout: 3000 });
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
