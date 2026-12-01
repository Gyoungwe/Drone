#!/usr/bin/env node
/**
 * P7 packaged acceptance on one candidate bundle (macOS). Each phase writes `<out>/p7-<phase>.json`:
 *
 *   node scripts/check-p7-packaged-acceptance.mjs --phase=a1|a2|a3 --out=<dir>
 *     [--candidate=/tmp/drone-p7-candidate-app/Drone.app] [--previous=/tmp/drone-p7-previous-app/Drone.app]
 *     [--rollback-to=<older stable @gyoungwe/pi-research version for A3b>] [--work=<scratch dir>]
 *
 * Plugins are not pinned: the candidate host installs the newest Release it can run, and the report
 * records each installed version with the SHA-256 of the exact archive the host verified.
 * `--rollback-to` must be an older stable pi-research Release the candidate can also run (its
 * plugin-api pin on the candidate's major line, minor no higher); without it A3b is BLOCKED.
 *
 * Every step records what the OS and the app actually reported. A step is PASS only on that evidence;
 * a quit that leaves the PID alive is FAIL even though a second request then cleans it up.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { access, cp, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import * as drv from "./check-p7-packaged-drivers.mjs";
import * as h from "./check-p7-packaged-helpers.mjs";

const { values: options } = parseArgs({
	options: {
		phase: { type: "string" },
		out: { type: "string" },
		candidate: { type: "string", default: "/tmp/drone-p7-candidate-app/Drone.app" },
		previous: { type: "string", default: "/tmp/drone-p7-previous-app/Drone.app" },
		"rollback-to": { type: "string" },
		work: { type: "string", default: "/tmp/drone-p7-work" },
		only: { type: "string" },
	},
});
if (!["a1", "a2", "a3"].includes(options.phase) || !options.out)
	throw new Error("Use --phase=a1|a2|a3 --out=<dir>");
const out = join(options.out, options.phase);
await mkdir(out, { recursive: true });
const asar = (bundle) => h.sha256(join(bundle, "Contents/Resources/app.asar"));
const report = {
	phase: options.phase,
	startedAt: new Date().toISOString(),
	candidate: { bundle: options.candidate, asarSha256: await asar(options.candidate) },
	steps: [],
	dialogs: [],
	quits: [],
	installed: [],
};
// RECORDED: a known 0.33.3 (044dab5d) defect, written down and not judged (owner decision, 2026-11-30).
const KNOWN = "RECORDED_KNOWN_PREVIOUS_DEFECT";
const step = (name, passed, evidence = {}) => {
	const status = [KNOWN, "BLOCKED"].includes(passed) ? passed : passed ? "PASS" : "FAIL";
	report.steps.push({ name, status, ...evidence });
	console.log(`${status} ${name}`);
};
const egress = {
	HTTPS_PROXY: process.env.HTTPS_PROXY ?? "http://127.0.0.1:7897",
	HTTP_PROXY: process.env.HTTP_PROXY ?? "http://127.0.0.1:7897",
	NO_PROXY: "127.0.0.1,localhost",
	NODE_USE_ENV_PROXY: "1",
	// Driver-side TLS proxy CA (owner-approved gh identity for GitHub hosts). Fuses strip NODE_EXTRA_CA_CERTS, so the host reads its own variable.
	...(process.env.P7_PROXY_CA && { DRONE_EXTRA_CA_CERTS: resolve(process.env.P7_PROXY_CA) }),
};

const live = [];
async function session(dirs, bundle, env = {}) {
	const model = await h.startModel((n) => `P7 loopback reply ${n} complete.`);
	await h.writeModelConfig(dirs.agent, model.url);
	const app = await h.launchApp(bundle, dirs, env);
	live.push(app);
	await h.waitWorkbench(app);
	return { app, model, version: (await app.api("getAppInfo")).version };
}

async function quit({ app, model }, name, known) {
	const result = await drv.quitApp(app, report.quits);
	await model.close();
	const exited = result.kill0 === "ESRCH";
	step(`${name}: Cmd+Q exits and kill -0 reads ESRCH`, exited || (known ? KNOWN : false), { quit: result });
	return result;
}

async function chat(app, dirs, text, label) {
	await h.openProjectDraft(app, dirs.project);
	const before = new Set(await h.sessionFiles(dirs.agent));
	const transcript = await h.chatThroughComposer(app, text, "complete.");
	const shot = await app.screenshot(join(out, `${label}-chat.png`));
	const file = await h.waitFor(async () => {
		for (const path of await h.sessionFiles(dirs.agent))
			if (
				!before.has(path) &&
				(await readFile(path, "utf8")).includes('"role":"assistant","content":[{"type":"text"')
			)
				return path;
	}, `${label} assistant message persisted`);
	return { transcript: transcript.slice(-400), file, shot };
}

async function a1a() {
	const dirs = await h.isolatedRoot(options.work, `a1a-${Date.now()}`);
	const run = await session(dirs, options.candidate);
	step("A1a: zero-domain first launch reaches the workbench", run.version === "0.33.4", {
		version: run.version,
	});
	const turn = await chat(run.app, dirs, "Hello P7 zero-domain", "a1a");
	step("A1a: GUI composer streams a loopback reply and persists JSONL", true, {
		...turn,
		requests: run.model.requests,
	});
	await quit(run, "A1a");
}

/** Run one package call while answering every host sheet; `decide(text)` picks the button per sheet. */
async function withSheets(app, label, call, decide = () => "允许") {
	const state = { settled: false };
	const pending = call.finally(() => {
		state.settled = true;
	});
	const shots = join(out, `sheet-${label.replace(/\W+/gu, "_")}-${Date.now()}`);
	await drv.answerSheets(app.pid, decide, report.dialogs, () => state.settled, shots);
	return pending;
}
const install = (app, name, decide) => withSheets(app, name, app.api("installPackage", name), decide);

/** The version the host installed and the SHA-256 of the release-cache archive it verified and installed from. */
async function installed(receipt) {
	if (receipt.status !== "succeeded") return undefined;
	const tarball = fileURLToPath(receipt.source.slice(`npm:${receipt.packageName}@`.length));
	const entry = {
		name: receipt.packageName,
		version: receipt.version,
		sha256: await h.sha256(tarball),
		tarball,
	};
	report.installed.push(entry);
	return entry;
}

/** The plugin's own binding.json shape (pi-knowledge has no binding editor): the activation's state grant points at its file grant. */
async function bindIsolatedVault(dialogs) {
	const grant = (label) => dialogs.filter((d) => d.panel?.includes(label)).at(-1)?.dir;
	const vault = await realpath(grant("文本"));
	const note = "# P7 acceptance note\n\nOne note about loopback zebra indexing.\n";
	await writeFile(join(vault, "p7-acceptance-note.md"), note);
	const vaultId = createHash("sha256").update(vault).digest("hex").slice(0, 24);
	const binding = { version: 1, vault, vaultId, revision: 1, profile: "project", depositMode: "run-only" };
	Object.assign(binding, { subagentPolicy: "none", updatedAt: new Date().toISOString() });
	await h.writeJson(join(grant("状态"), "binding.json"), binding);
	return binding;
}

/** Enable the knowledge UI, bind an isolated vault, read through the index resource, then disable. */
async function knowledgeWorker(app) {
	const from = report.dialogs.length;
	const enabling = drv.enable(app, "drone-knowledge");
	const running = () => h.pluginWorkers(app.pid).length > 0;
	await drv.answerSheets(app.pid, () => "允许", report.dialogs, running, join(out, "sheet-knowledge-ui"));
	const [worker] = h.pluginWorkers(app.pid);
	const flags = / --permission .*--allow-fs-read=\S+pi-knowledge /u.test(worker?.command ?? "");
	const ps = worker && { pid: worker.pid, ppid: worker.ppid, command: worker.command.slice(0, 400) };
	const isolated = { enabling: await enabling, appPid: app.pid, worker: ps };
	step(
		"A1b: allowed activation runs an isolated worker under Drone",
		worker?.ppid === app.pid && flags,
		isolated,
	);
	const binding = await bindIsolatedVault(report.dialogs.slice(from));
	const read = { binding, ...(await drv.knowledgeRead(app, worker?.pid, out)) };
	read.log = h.logLines(app.logPath, /plugin-resources|Knowledge index/u);
	step("A1b: bound vault opens the index resource on first use; overview and search hit", read.ok, read);
	const disabled = await drv.disable(app, "drone-knowledge", worker?.pid ?? 0);
	disabled.pids = [worker?.pid, read.resource?.pid];
	disabled.states = disabled.pids.map((pid) => pid && h.pidState(pid));
	const ended = disabled.result === "resolved" && disabled.states.every((state) => state === "ESRCH");
	step("A1b: disabling the knowledge UI ends its worker and index resource", ended, disabled);
}

async function a1b() {
	const dirs = await h.isolatedRoot(options.work, `a1b-${Date.now()}`);
	const registry = await h.startRegistry(new Map(), "https://registry.npmmirror.com");
	const run = await session(dirs, options.candidate, { ...h.registryEnv(registry.url), ...egress });
	const app = run.app;
	await app.api("uiPluginsSetEnabled", true);
	const evidence = await install(app, "@gyoungwe/pi-evidence");
	step("A1b: install released @gyoungwe/pi-evidence", evidence.status === "succeeded", {
		receipt: evidence,
		installed: await installed(evidence),
	});
	const denied = await install(app, "@gyoungwe/pi-knowledge", (text) =>
		text.includes("桌面后台") ? "拒绝" : "允许",
	);
	const deniedWorkers = h.pluginWorkers(app.pid);
	const refused = report.dialogs.some((d) => d.button === "拒绝");
	const deniedOk = refused && denied.status === "failed" && !deniedWorkers.length;
	const deniedEvidence = { receipt: denied, workers: deniedWorkers };
	step("A1b: denying activation fails visibly with no worker left", deniedOk, deniedEvidence);
	const allowed = await install(app, "@gyoungwe/pi-knowledge");
	step("A1b: allowing activation installs @gyoungwe/pi-knowledge", allowed.status === "succeeded", {
		receipt: allowed,
		installed: await installed(allowed),
		ui: await app.api("uiPluginsList"),
	});
	if (allowed.status === "succeeded") await knowledgeWorker(app);
	report.configuredAfterInstall = await app.api("listConfiguredPackages");
	for (const name of ["@gyoungwe/pi-evidence", "@gyoungwe/pi-knowledge"]) {
		const listed = (entry) => entry.source === `npm:${name}` || entry.source.startsWith(`npm:${name}@`);
		if (!report.configuredAfterInstall.some(listed)) continue;
		const removed = await app.api("removePackage", `npm:${name}`, "user");
		const path = join(dirs.agent, "npm/node_modules", name);
		const gone = !existsSync(path) && !(await app.api("listConfiguredPackages")).some(listed);
		step(`A1b: removePackage ${name} clears config and directory`, removed.status === "succeeded" && gone, {
			receipt: removed,
		});
	}
	report.registryLog = registry.log;
	await quit(run, "A1b");
	await registry.close();
}

/** The candidate host installs the newest research-suite it can run; that verified archive becomes the preset. */
const preset = {};
async function compatiblePreset() {
	const dirs = await h.isolatedRoot(options.work, `preset-${Date.now()}`);
	const registry = await h.startRegistry(new Map(), "https://registry.npmmirror.com");
	const run = await session(dirs, options.candidate, { ...h.registryEnv(registry.url), ...egress });
	const receipt = await install(run.app, "@gyoungwe/research-suite");
	step("Preset: candidate installs the newest compatible research-suite", receipt.status === "succeeded", {
		receipt,
	});
	await quit(run, "Preset resolution");
	await registry.close();
	const release = await installed(receipt);
	if (!release) throw new Error("No compatible research-suite release could be installed for the preset");
	return release;
}

/** Copy a bundle and stage the newest compatible research-suite preset beside (not inside) its asar. */
async function presetBundle(source, bundle) {
	preset.release ??= compatiblePreset();
	const { name, version, tarball, sha256 } = await preset.release;
	const manifest = join(options.work, "preset-manifest.json");
	const packages = [{ name, version, tarball, sha256 }];
	await h.writeJson(manifest, { presetId: "research-suite", presetVersion: version, packages });
	await access(bundle).catch(() => cp(source, bundle, { recursive: true, verbatimSymlinks: true }));
	execFileSync("node", [
		"scripts/stage-preset.mjs",
		manifest,
		"--out",
		join(bundle, "Contents/Resources/bundled-preset"),
	]);
	return { bundle, asarSha256: await asar(bundle), preset: { name, version, sha256 } };
}

async function a1c() {
	const bundle = "/tmp/drone-p7-candidate-preset-app/Drone.app";
	report.presetApp = await presetBundle(options.candidate, bundle);
	const dirs = await h.isolatedRoot(options.work, `a1c-${Date.now()}`);
	const marker = () => readFile(join(dirs.profile, "preset-install.json"), "utf8").then(JSON.parse);
	const first = await session(dirs, bundle);
	const installed = await first.app.api("listConfiguredPackages");
	step(
		"A1c: first launch installs the bundled preset and records it",
		installed.some((e) => e.source.startsWith("npm:@gyoungwe/research-suite")),
		{
			marker: await marker(),
			configured: installed,
		},
	);
	await first.app.screenshot(join(out, "a1c-first-launch.png"));
	const removed = await first.app.api("removePackage", "npm:@gyoungwe/research-suite", "user");
	step("A1c: user removes the preset package", removed.status === "succeeded", { receipt: removed });
	await quit(first, "A1c first launch");
	const second = await session(dirs, bundle);
	const after = await second.app.api("listConfiguredPackages");
	const kept = await marker();
	step(
		"A1c: second launch does not reinstall the removed preset",
		!after.some((e) => e.source.includes("research-suite")),
		{
			configured: after,
			marker: kept,
		},
	);
	await second.app.screenshot(join(out, "a1c-second-launch.png"));
	await quit(second, "A1c second launch");
}

/** The 0.33.3 turn: a suppressed reply is recorded, and the session that holds the prompt is still used. */
async function previousTurn(app, dirs) {
	const turn = await chat(app, dirs, "Session one on 0.33.3", "a3a-step1").catch((error) => ({
		error: String(error),
	}));
	if (!turn.error) return turn;
	const prompt = '"text":"Session one on 0.33.3"';
	const files = await h.sessionFiles(dirs.agent);
	for (const file of files) if ((await readFile(file, "utf8")).includes(prompt)) turn.file = file;
	turn.log = h.logLines(app.logPath, /delivery|ledger/iu);
	await app.screenshot(join(out, "a3a-step1-chat.png"));
	return turn;
}

/** 0.33.3 (044dab5d) shows no window without a knowledge plugin (T638), so it runs with the preset staged. */
async function a3a() {
	const previous = "/tmp/drone-p7-previous-preset-app/Drone.app";
	report.previous = { source: options.previous, ...(await presetBundle(options.previous, previous)) };
	const dirs = await h.isolatedRoot(options.work, `a3a-${Date.now()}`);
	const old = await session(dirs, previous);
	const one = await previousTurn(old.app, dirs);
	const v = { version: old.version, ...one };
	step("A3a step 1: 0.33.3 writes session #1 with the prompt", old.version === "0.33.3" && one.file, v);
	step("A3a step 1: 0.33.3 streams a reply (T643 defect B in 044dab5d)", !one.error || KNOWN, v);
	await quit(old, "A3a step 1 (0.33.3)", true);
	const next = await session(dirs, options.candidate);
	const kept = await drv.sessionsReadable(next.app, [drv.sessionId(one.file)]);
	const two = await chat(next.app, dirs, "Session two on 0.33.4", "a3a-step2");
	const upgraded = next.version === "0.33.4" && kept.every((row) => row.listed && row.prompt);
	step("A3a step 2: 0.33.4 reads session #1 and creates session #2", upgraded, {
		version: next.version,
		kept,
		...two,
	});
	await quit(next, "A3a step 2 (0.33.4)");
	const back = await session(dirs, previous);
	const both = await drv.sessionsReadable(back.app, [drv.sessionId(one.file), drv.sessionId(two.file)]);
	await back.app.screenshot(join(out, "a3a-step3-rollback.png"));
	const rolled = back.version === "0.33.3" && both.every((row) => row.listed && row.prompt) && both[1].text;
	step("A3a step 3: rollback to 0.33.3 reads sessions #1 and #2", rolled, { version: back.version, both });
	await quit(back, "A3a step 3 (0.33.3)", true);
}

async function a3b() {
	const args = ["scripts/check-packaged-desktop.mjs", options.candidate, "--lifecycle-fixture"];
	const smoke = execFileSync("node", args, {
		encoding: "utf8",
		env: { ...process.env, TMPDIR: options.work },
	});
	const result = JSON.parse(smoke.trim().split("\n").at(-1));
	const name = "A3b: --lifecycle-fixture next-session upgrade, deferred reload, rollback, remove, restore";
	step(name, result.passed, { lifecycle: result.lifecycleAcceptance, root: result.root });
}

/** Install the newest compatible pi-research, then roll back to `--rollback-to`, update, roll back and remove. */
async function a3bResearch() {
	const dirs = await h.isolatedRoot(options.work, `a3b-${Date.now()}`);
	const registry = await h.startRegistry(new Map(), "https://registry.npmmirror.com");
	const run = await session(dirs, options.candidate, { ...h.registryEnv(registry.url), ...egress });
	const name = "@gyoungwe/pi-research";
	const older = options["rollback-to"];
	const rollback = () => withSheets(run.app, "rollback", run.app.api("rollbackPackage", name, older));
	const sequence = [await install(run.app, name)];
	const latest = await installed(sequence[0]);
	if (latest && older) {
		sequence.push(await rollback());
		sequence.push(await withSheets(run.app, "update", run.app.api("updatePackage", name)));
		sequence.push(await rollback());
		sequence.push(await run.app.api("removePackage", `npm:${name}`, "user"));
	}
	const passed = sequence.length === 5 && sequence.every((receipt) => receipt.status === "succeeded");
	const status = passed || (sequence.length === 1 ? "BLOCKED" : false);
	const route = `${latest?.version} → ${older} → ${sequence[2]?.version} → ${sequence[3]?.version} → remove`;
	step(`A3b: released ${name} ${route}`, status, { sequence, installed: latest, rollbackTo: older ?? null });
	report.registryLog = registry.log;
	await quit(run, "A3b");
	await registry.close();
}

const a2 = () => drv.runA2({ options, out, report, step, session, quit, install });
const phases = { a1: [a1a, a1b, a1c], a2: [a2], a3: [a3a, a3b, a3bResearch] };
const selected = options.only?.split(",");
for (const run of phases[options.phase].filter((fn) => !selected || selected.includes(fn.name))) {
	try {
		await run();
	} catch (error) {
		step(`${run.name}: aborted`, false, { error: String(error?.stack ?? error).slice(0, 1200) });
	}
}
// An aborted step can leave its app running; record and end it so the next phase starts clean.
report.leftovers = live.filter((app) => h.pidState(app.pid) === "alive").map((app) => app.pid);
for (const pid of report.leftovers) process.kill(pid, "SIGKILL");
report.finishedAt = new Date().toISOString();
const judged = report.steps.filter((entry) => entry.status !== KNOWN);
report.passed = judged.length > 0 && judged.every((entry) => entry.status === "PASS");
report.status = report.passed ? "PASS" : "FAIL";
await h.writeJson(
	join(options.out, `p7-${options.phase}${options.only ? `-${selected.join("-")}` : ""}.json`),
	report,
);
console.log(
	`${options.phase}: ${report.status} (${report.steps.filter((e) => e.status === "PASS").length}/${report.steps.length})`,
);
process.exit(report.passed ? 0 : 1);
