import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import {
	hookEnv,
	readJsonSafe,
	spawnTool,
	stateRoot,
	TWELVE_HOURS_MS,
	writeJsonSafe,
} from "./modern-web-guidance-support.mjs";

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
