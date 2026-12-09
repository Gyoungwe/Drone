import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BOOT_SMOKE_FATAL_MARKERS = [
	"[bootstrap] fatal startup error",
	"Cannot find module",
	"failed to register antigravity-acp provider",
];

/** Verify `pi-antigravity-acp-provider/src/acp/supervisor.mjs` is unpacked outside `app.asar`. */
export async function checkMacAntigravitySupervisor(appPath, source, addCheck) {
	const unpackedRoot = join(appPath, "Contents", "Resources", "app.asar.unpacked");
	try {
		await stat(unpackedRoot);
	} catch {
		return;
	}
	const supervisorPath = join(
		unpackedRoot,
		"node_modules",
		"pi-antigravity-acp-provider",
		"src",
		"acp",
		"supervisor.mjs",
	);
	try {
		await stat(supervisorPath);
		addCheck(
			"mac-antigravity-supervisor",
			"PASS",
			"Drone.app contains unpacked pi-antigravity-acp-provider supervisor.mjs",
			{ source, path: supervisorPath },
		);
	} catch {
		addCheck(
			"mac-antigravity-supervisor",
			"FAIL",
			`missing unpacked pi-antigravity-acp-provider/src/acp/supervisor.mjs in ${source}`,
		);
	}
}

function summarizeOutput(text, maxChars = 600) {
	const trimmed = text.trim();
	if (!trimmed) return "(empty)";
	return trimmed.length <= maxChars ? trimmed : `...${trimmed.slice(-maxChars)}`;
}

/**
 * Evaluate collected boot smoke logs and stdio streams.
 * Returns `{ status: "PASS" | "FAIL" | "PENDING", reason: string }`.
 */
export function evaluateBootSmokeOutput({
	logText = "",
	stdout = "",
	stderr = "",
	exited = false,
	exitCode = null,
	exitSignal = null,
}) {
	const combined = [logText, stdout, stderr].filter(Boolean).join("\n");
	for (const marker of BOOT_SMOKE_FATAL_MARKERS) {
		if (combined.includes(marker)) {
			return {
				status: "FAIL",
				reason: `boot smoke detected "${marker}": ${summarizeOutput(combined)}`,
			};
		}
	}
	if (logText.includes("app ready") && logText.includes("core ready")) {
		return { status: "PASS", reason: "packaged Drone.app logged app ready and core ready without errors" };
	}
	if (exited) {
		return {
			status: "FAIL",
			reason: `packaged Drone.app exited before core ready (code=${exitCode ?? "null"}, signal=${exitSignal ?? "none"}): ${summarizeOutput(combined)}`,
		};
	}
	return { status: "PENDING", reason: "waiting for app ready and core ready" };
}

async function readMainLogText(logsDir) {
	try {
		const entries = (await readdir(logsDir)).filter((name) => /^main-.*\.log$/u.test(name)).sort();
		if (entries.length === 0) return "";
		const chunks = await Promise.all(entries.map((name) => readFile(join(logsDir, name), "utf8")));
		return chunks.join("\n");
	} catch {
		return "";
	}
}

function killProcessGroup(pid, signal) {
	if (typeof pid !== "number" || pid <= 0 || process.platform === "win32") return false;
	try {
		process.kill(-pid, signal);
		return true;
	} catch {
		return false;
	}
}

async function terminateChild(child, graceMs = 5_000, forceWaitMs = 2_000) {
	if (child.exitCode === null && child.signalCode === null) {
		await new Promise((resolve) => {
			let settled = false;
			let forceTimer;
			const finish = () => {
				if (settled) return;
				settled = true;
				clearTimeout(killTimer);
				clearTimeout(forceTimer);
				resolve();
			};
			child.once("close", finish);
			child.once("exit", finish);
			const killTimer = setTimeout(() => {
				if (child.exitCode === null && child.signalCode === null) {
					if (!killProcessGroup(child.pid, "SIGKILL")) {
						try {
							child.kill("SIGKILL");
						} catch {
							// Ignore already-exited race.
						}
					}
					forceTimer = setTimeout(finish, forceWaitMs);
				} else {
					finish();
				}
			}, graceMs);
			try {
				child.kill("SIGTERM");
			} catch {
				finish();
			}
		});
	}
	// Reap any lingering Electron helper subprocesses in the detached process group
	// so DMG unmount (`hdiutil detach`) and subsequent smoke runs never race with orphans.
	killProcessGroup(child.pid, "SIGKILL");
}

function appendBounded(current, chunk, limit = 16_384) {
	const next = current + chunk.toString("utf8");
	return next.length <= limit ? next : next.slice(-limit);
}

function createBootProcessState(child) {
	const state = {
		stdout: "",
		stderr: "",
		exited: false,
		exitCode: null,
		exitSignal: null,
		spawnError: null,
	};
	child.stdout?.on("data", (chunk) => {
		state.stdout = appendBounded(state.stdout, chunk);
	});
	child.stderr?.on("data", (chunk) => {
		state.stderr = appendBounded(state.stderr, chunk);
	});
	child.once("error", (error) => {
		state.spawnError = error;
		state.exited = true;
	});
	child.once("exit", (code, signal) => {
		state.exited = true;
		state.exitCode = code;
		state.exitSignal = signal;
	});
	return state;
}

async function pollBootSmoke(logsDir, state, { binary, timeoutMs, pollIntervalMs }) {
	const deadline = Date.now() + timeoutMs;
	let logText = "";
	while (Date.now() < deadline) {
		if (state.spawnError) {
			return { status: "FAIL", reason: `failed to spawn ${binary}: ${state.spawnError.message}` };
		}
		logText = await readMainLogText(logsDir);
		const verdict = evaluateBootSmokeOutput({ logText, ...state });
		if (verdict.status !== "PENDING") return verdict;
		await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
	}
	logText = await readMainLogText(logsDir);
	const finalVerdict = evaluateBootSmokeOutput({ logText, ...state });
	if (finalVerdict.status !== "PENDING") return finalVerdict;
	const combined = [logText, state.stdout, state.stderr].filter(Boolean).join("\n");
	return {
		status: "FAIL",
		reason: `timed out after ${timeoutMs}ms waiting for app ready and core ready: ${summarizeOutput(combined)}`,
	};
}

/**
 * Launch the packaged macOS `Drone.app` in a fully isolated temp environment with `--hidden`
 * and verify `bootDroneCore()` reaches `app ready` + `core ready` without fatal/ACP errors.
 */
export async function checkMacAppBootSmoke(
	appPath,
	source,
	{ addCheck, arch, timeoutMs = 45_000, pollIntervalMs = 250 } = {},
) {
	const targetArch = arch ?? process.arch;
	if (process.platform !== "darwin" || targetArch !== process.arch) {
		addCheck(
			"mac-boot-smoke",
			"NOT_RUN",
			`skipped boot smoke on ${process.platform}/${process.arch} for target arch ${targetArch}`,
			{ source, arch: targetArch },
		);
		return;
	}

	const smokeRoot = await mkdtemp(join(tmpdir(), "drone-boot-smoke-"));
	const userDataDir = join(smokeRoot, "userData");
	const homeDir = join(smokeRoot, "home");
	const piAgentDir = join(smokeRoot, "piAgentDir");
	const knowledgeDir = join(smokeRoot, "knowledge");
	await Promise.all([
		mkdir(userDataDir, { recursive: true }),
		mkdir(homeDir, { recursive: true }),
		mkdir(piAgentDir, { recursive: true }),
		mkdir(knowledgeDir, { recursive: true }),
	]);

	const binary = join(appPath, "Contents", "MacOS", "Drone");
	let child;
	try {
		child = spawn(binary, [`--user-data-dir=${userDataDir}`, "--hidden"], {
			detached: process.platform !== "win32",
			env: {
				...process.env,
				HOME: homeDir,
				PI_CODING_AGENT_DIR: piAgentDir,
				DRONE_KNOWLEDGE_DIR: knowledgeDir,
				DRONE_DISABLE_AUTO_UPDATE: "1",
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		const state = createBootProcessState(child);
		const verdict = await pollBootSmoke(join(userDataDir, "logs"), state, {
			binary,
			timeoutMs,
			pollIntervalMs,
		});
		addCheck("mac-boot-smoke", verdict.status, verdict.reason, { source, arch: targetArch });
	} finally {
		if (child) await terminateChild(child);
		await rm(smokeRoot, { recursive: true, force: true });
	}
}
