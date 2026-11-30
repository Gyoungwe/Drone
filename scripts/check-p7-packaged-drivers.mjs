/** P7 drivers: Orca Accessibility (native sheets, Cmd+Q), quit readback, session readback and the A2 dispose phase. */
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as h from "./check-p7-packaged-helpers.mjs";

const { delay, pidState } = h;
const CMD_Q = ["--key", "Cmd+Q", "--allow-system-shortcut", "--no-screenshot"];

/** Async so this process keeps serving CDP/registry/model traffic while Orca waits on the app. */
export function orca(args) {
	return new Promise((resolve) => {
		execFile("orca", ["computer", ...args], { encoding: "utf8", timeout: 60_000 }, (error, stdout, stderr) =>
			resolve({ ok: !error, text: `${stdout}${stderr}`.trim() }),
		);
	});
}

/** Window screenshot from Orca's capture, which unlike CDP includes native sheets. */
export async function orcaShot(pid, path) {
	const { text } = await orca(["get-app-state", "--app", `pid:${pid}`, "--json", "--max-elements", "1"]);
	const source = JSON.parse(text).result?.screenshot?.path;
	if (source) await copyFile(source, path);
	return source ? path : undefined;
}

/**
 * Normal quit request (Cmd+Q, or SIGTERM when Orca refuses a background hotkey), then the OS readback.
 * A survivor is reported, never hidden; only after that readback do further requests clean it up.
 */
export async function quitApp(app, record) {
	app.closeCdp?.();
	const started = Date.now();
	const exited = {};
	app.child.once("exit", () => (exited.ms = Date.now() - started));
	const hotkey = await orca(["hotkey", "--app", `pid:${app.pid}`, ...CMD_Q]);
	const sent = hotkey.text.includes("Hotkey attempted");
	if (!sent) app.child.kill("SIGTERM");
	const result = {
		pid: app.pid,
		request: sent ? "Cmd+Q" : "SIGTERM (Orca refused Cmd+Q)",
		orca: hotkey.text.slice(0, 160),
	};
	const settle = (ms) =>
		app.child.exitCode === null ? Promise.race([once(app.child, "exit"), delay(ms)]) : undefined;
	await settle(20_000);
	result.kill0 = pidState(app.pid);
	result.exitedAfterMs = exited.ms;
	result.cleanup = [];
	for (const signal of ["SIGTERM", "SIGTERM", "SIGKILL"]) {
		if (pidState(app.pid) !== "alive") break;
		app.child.kill(signal);
		await settle(10_000);
		result.cleanup.push({ signal, kill0: pidState(app.pid) });
	}
	record?.push(result);
	return result;
}

/** Two dispose-failure fixture tarballs (throw, hang), packed locally for the loopback registry. */
export async function buildDisposeFixtures(work) {
	const local = new Map();
	for (const mode of ["throw", "hang"]) {
		const name = `p7-dispose-${mode}`;
		const dir = join(work, "fixtures", name);
		const fail =
			mode === "throw"
				? 'throw new Error("P7 fixture dispose() failure after use");'
				: "return new Promise(() => {});";
		const runtime = `export default (context) => {\n\tconst used = { value: false };\n\treturn {\n\t\toperations: { receipt: { inputSchema: { type: "object" }, resultSchema: { type: "object" }, effect: "read", execute: async () => { used.value = true; return { pid: process.pid, ppid: process.ppid, applicationId: context.applicationId }; } } },\n\t\tdispose: async () => { if (used.value) ${fail} },\n\t};\n};\n`;
		const files = {
			"package.json": {
				name,
				version: "1.1.0",
				type: "module",
				files: ["runtime.mjs", "plugin.manifest.json", "ui"],
			},
			"plugin.manifest.json": {
				schemaVersion: 1,
				id: name,
				version: "1.1.0",
				hosts: ["drone-desktop"],
				entrypoints: { desktopRuntime: "./runtime.mjs", ui: "./ui/plugin.json" },
				permissions: { filesystem: [], network: [], subprocess: [], externalWrites: false },
			},
			"ui/plugin.json": {
				name: `${name}-ui`,
				version: "1.1.0",
				droneUi: 2,
				main: "index.js",
				headless: true,
			},
		};
		await mkdir(join(dir, "ui"), { recursive: true });
		for (const [file, value] of Object.entries(files)) await h.writeJson(join(dir, file), value);
		await writeFile(join(dir, "runtime.mjs"), runtime);
		const ui = `export function activate({ runtime }) {\n\t(window.__p7Runtimes ??= {})[${JSON.stringify(name)}] = runtime;\n}\n`;
		await writeFile(join(dir, "ui/index.js"), ui);
		const pack = ["pack", "--ignore-scripts", "--pack-destination", join(work, "fixtures")];
		execFileSync("npm", pack, { cwd: dir, stdio: "ignore" });
		const { entry } = await h.localPackage([join(work, "fixtures", `${name}-1.1.0.tgz`)]);
		local.set(name, entry);
	}
	return local;
}

/** Enable the fixture's UI, answer any activation sheet, and return the worker the receipt reports. */
export async function activate(app, name, dialogs) {
	const enabling = enable(app, name);
	const receipt = `window.__p7Runtimes?.[${JSON.stringify(name)}]?.invoke("receipt", {})`;
	const state = { done: false };
	const reading = h.waitFor(() => app.evaluate(receipt), `${name} receipt`, 90_000);
	const settle = () => (state.done = true);
	reading.then(settle, settle);
	const done = () => state.done;
	await answerSheets(app.pid, () => "允许", dialogs, done, undefined, 90_000);
	const worker = await reading;
	return { ...worker, enabling: await enabling, ps: h.psRows((r) => r.pid === worker.pid)[0] };
}

/** Disable the fixture UI; the result string is the error the host surfaced, if any. */
export async function disable(app, name, pid) {
	const started = Date.now();
	const off = app.api("uiPluginsSetPluginEnabled", `${name}-ui`, false);
	const result = await off.then(() => "resolved", String);
	const elapsedMs = Date.now() - started;
	await h.delay(1500);
	return { result, elapsedMs, kill0: h.pidState(pid) };
}

/** Each session id is listed, opens, and still holds the loopback reply. */
export async function sessionsReadable(app, ids) {
	const all = await app.api("listAllSessions");
	const rows = [];
	for (const id of ids) {
		const meta = all.find((entry) => entry.sessionId === id);
		const opened = meta && (await app.api("openSession", meta.sessionFile));
		const messages = opened ? await app.api("getSessionMessages", opened.sessionId) : [];
		rows.push({
			id,
			listed: Boolean(meta),
			messages: messages.length,
			prompt: JSON.stringify(messages).includes("Session "),
			text: JSON.stringify(messages).includes("complete."),
		});
	}
	return rows;
}

export const sessionId = (file) => file.match(/_([0-9a-f-]{36})\.jsonl$/u)?.[1];

/**
 * Answer every host sheet that appears until `done()`: `decide(text)` picks the button for each sheet's
 * own text. Records the sheet text, the button pressed and a window capture that includes the sheet.
 */
export async function answerSheets(pid, decide, record, done, shotPrefix, timeout = 120_000) {
	const grants = "/tmp/drone-p7-grants";
	const deadline = Date.now() + timeout;
	while (!done() && Date.now() < deadline) {
		const { text } = await orca(["get-app-state", "--app", `pid:${pid}`, "--no-screenshot"]);
		const rows = text.split("\n").map((row) => row.trim());
		const start = rows.findIndex((row) => /^\d+ sheet/u.test(row));
		if (start < 0) {
			await delay(500);
			continue;
		}
		if (rows.some((row) => /^\d+ pop up button 位置：/u.test(row))) {
			record.push({ at: new Date().toISOString(), pid, ...(await choosePanelDirectory(pid, grants)) });
			continue;
		}
		const sheet = rows.slice(start, start + 12).filter((row) => /^\d+ (sheet|text|button)/u.test(row));
		const button = decide(sheet.join("\n"));
		const line = sheet.find(
			(row) => row.endsWith(` button ${button}`) || new RegExp(`^\\d+ button ${button}$`, "u").test(row),
		);
		const shot = shotPrefix && (await orcaShot(pid, `${shotPrefix}-${record.length}.png`));
		if (!line)
			record.push({ at: new Date().toISOString(), pid, sheet: rows.slice(start, start + 40), button, shot });
		assert(line, `button ${button} missing in sheet`);
		const click = await orca(["click", "--app", `pid:${pid}`, "--element-index", line.split(" ")[0]]);
		record.push({ at: new Date().toISOString(), pid, sheet, button, shot, click: click.text.slice(0, 120) });
		await delay(1000);
	}
}

/**
 * Native directory panel. Default policy "cancel": record the panel and the workers present, then cancel (the host
 * ends the activation). Policy "foreground" (P7_PANEL_POLICY, needs the owner's consent to take the screen) uses
 * Go to Folder to confirm a fresh /tmp grant directory, and cancels unless the panel shows exactly that folder.
 * Nothing from the panel's file list is recorded: it shows real user folders.
 */
async function choosePanelDirectory(pid, grants) {
	const read = async () =>
		(await orca(["get-app-state", "--app", `pid:${pid}`, "--no-screenshot"])).text.split("\n");
	const press = (row) => orca(["click", "--app", `pid:${pid}`, "--element-index", row.trim().split(" ")[0]]);
	const front = (...args) => orca([...args, "--app", `pid:${pid}`, "--restore-window", "--no-screenshot"]);
	const title = (await read()).find((row) => /^\d+ sheet/u.test(row.trim()))?.trim();
	const policy = process.env.P7_PANEL_POLICY ?? "cancel";
	const evidence = { panel: title, policy, workers: h.pluginWorkers(pid) };
	if (policy === "foreground") {
		evidence.dir = join(grants, `grant-${Date.now()}`);
		await mkdir(evidence.dir, { recursive: true });
		await front("hotkey", "--key", "Cmd+Shift+G");
		await delay(800);
		await front("type-text", "--text", evidence.dir);
		await front("press-key", "--key", "Return");
		await delay(1500);
	}
	const rows = await read();
	const at = (pattern) => rows.find((row) => pattern.test(row.trim()));
	const shown = evidence.dir && at(new RegExp(`位置：, Value: ${evidence.dir.split("/").at(-1)}$`, "u"));
	const cancel = rows.findIndex((row) => /^\d+ button 取消$/u.test(row.trim()) && !/^\t{4}/u.test(row));
	const confirm = shown ? rows.slice(cancel + 1).find((row) => / button /u.test(row)) : rows[cancel];
	evidence.button = confirm.trim().replace(/^\d+ /u, "");
	evidence.click = (await press(confirm)).text.slice(0, 80);
	await delay(1000);
	const label = (row) => row?.trim().replace(/^\d+ /u, "");
	evidence.panelClosed = !(await read()).some((row) => label(row) === label(title));
	return evidence;
}

/** Open the knowledge page (overview), search the bound note, and record the index resource worker it starts. */
export async function knowledgeRead(app, workerPid, out) {
	const text = () => app.evaluate("document.body.innerText");
	const until = (pattern, label) =>
		h.waitFor(async () => pattern.test(await text()), label, 60_000).catch(String);
	const press = (label) =>
		app.evaluate(
			`[...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "${label}")?.click()`,
		);
	await press("知识库");
	const overview = await until(/1 篇笔记.*索引已就绪/u, "Knowledge overview");
	await app.evaluate(
		`document.querySelector("input[type=search]").focus() || document.execCommand("insertText", false, "zebra")`,
	);
	await press("搜索");
	const hit = await until(/L1–\d+ · [0-9a-f]+\n# P7 acceptance note/u, "Knowledge search hit");
	const isResource = (w) => w.pid !== workerPid && / --permission .* --allow-fs-write=/u.test(w.command);
	const resource = h.pluginWorkers(app.pid).find(isResource);
	const shot = await app.screenshot(join(out, "a1b-knowledge-search.png"));
	const ok = overview === true && hit === true && resource?.ppid === app.pid;
	const page = (await text()).split("账户菜单").at(-1).slice(0, 700);
	const ps = resource && {
		pid: resource.pid,
		ppid: resource.ppid,
		command: resource.command.split(" --eval")[0],
	};
	return { ok, overview, hit, page, shot, resource: ps };
}

export const enable = (app, name) =>
	app.api("uiPluginsSetPluginEnabled", `${name}-ui`, true).then(() => "resolved", String);

/** After a failed dispose, re-enabling in the same run must be refused: no sheet and no worker. */
async function reenableRefused(ctx, app, name, pid1) {
	const enabled = await enable(app, name);
	await delay(3000);
	const { text } = await orca(["get-app-state", "--app", `pid:${app.pid}`, "--no-screenshot"]);
	const sheet = /^\s*\d+ sheet/mu.test(text);
	const read = `window.pi.uiPluginsReadCode(${JSON.stringify(`${name}-ui`)}).then((r) => r.error ?? "ok", String)`;
	const readCode = await app.evaluate(read);
	const workers = h.pluginWorkers(app.pid);
	const refused = enabled !== "resolved" && !sheet && !workers.length;
	const evidence = { pid1, enabled, sheet, readCode, workers };
	ctx.step(`A2: ${name} re-enable in the same run is refused, no sheet, no worker`, refused, evidence);
}

const isolatedWorker = (worker, appPid) =>
	worker.ps?.ppid === appPid &&
	worker.ps.command.includes("/Contents/Resources/plugin-runtime/") &&
	worker.ps.command.includes(" --permission ");

/** One quit request, then the app's own log: plugin id plus its original error, no `"error":{}`, will-quit. */
async function quitWithLog(ctx, run, label, name, reason, workerPid) {
	const result = await ctx.quit(run, label);
	const text = readFileSync(run.app.logPath, "utf8");
	const line = text.split("\n").find((row) => row.includes("quitting anyway")) ?? "";
	const log = {
		line: line.slice(0, 240),
		plugin: line.includes(`{"plugin":"${name}"}`),
		reason: text.includes(reason),
		lostError: text.includes('"error":{}'),
		willQuit: text.includes("will-quit"),
		lines: h.logLines(
			run.app.logPath,
			/quitting anyway|will-quit|before-quit|cleanup|settle|dispose\(/iu,
			16,
		),
	};
	const workerKill0 = h.pidState(workerPid);
	const workersAfterQuit = h.psRows((row) => row.ppid === run.app.pid);
	const ok = log.plugin && log.reason && !log.lostError && log.willQuit && workerKill0 === "ESRCH";
	const evidence = { ...log, workerPid, workerKill0, workersAfterQuit, exitedAfterMs: result.exitedAfterMs };
	ctx.step(`${label}: log names the plugin and its original error`, ok && !workersAfterQuit.length, evidence);
}

/** Launch 1: disable fails, same-run re-enable refused, one quit. Launch 2: re-enable works, quit without disabling. */
async function a2Fixture(ctx, local, name) {
	const { options, out, report, step, session, install } = ctx;
	const reason = name.endsWith("throw")
		? "P7 fixture dispose() failure after use"
		: "did not settle shutdown within 500ms";
	const dirs = await h.isolatedRoot(options.work, `a2-${name}-${Date.now()}`);
	const registry = await h.startRegistry(local, "https://registry.npmmirror.com");
	const env = h.registryEnv(registry.url);
	const run = await session(dirs, options.candidate, env);
	const app = run.app;
	// The loader skips every UI plugin while the global UI-plugin switch is off.
	await app.api("uiPluginsSetEnabled", true);
	const receipt = await install(app, name);
	step(`A2: ${name} installs and activates after approval`, receipt.status === "succeeded", { receipt });
	const first = await activate(app, name, report.dialogs);
	const stopped = await disable(app, name, first.pid);
	const surfaced = stopped.result !== "resolved" && stopped.kill0 === "ESRCH";
	step(
		`A2: ${name} disable surfaces the dispose failure and the worker is killed`,
		isolatedWorker(first, app.pid) && surfaced,
		{
			worker: first.ps,
			appPid: app.pid,
			...stopped,
			log: h.logLines(app.logPath, /dispos|shutdown|SIGKILL|settle/iu),
		},
	);
	await reenableRefused(ctx, app, name, first.pid);
	await app.screenshot(join(out, `a2-${name}.png`));
	await quitWithLog(ctx, run, `A2 ${name} quit after failed disable`, name, reason, first.pid);
	const again = await session(dirs, options.candidate, env);
	const second = await activate(again.app, name, report.dialogs);
	const restarted = { pid1: first.pid, pid2: second.pid, worker: second.ps, appPid: again.app.pid };
	const fresh = second.pid !== first.pid && isolatedWorker(second, again.app.pid);
	step(`A2: ${name} after restart enables again with a new worker`, fresh, restarted);
	await again.app.screenshot(join(out, `a2-${name}-restart.png`));
	await quitWithLog(ctx, again, `A2 ${name} quit without disabling`, name, reason, second.pid);
	await registry.close();
}

/** P7-A2: each dispose-failure fixture in its own isolated profile of the candidate. */
export async function runA2(ctx) {
	const { options, report, step } = ctx;
	const local = await buildDisposeFixtures(options.work);
	report.fixtures = Object.fromEntries([...local].map(([name, entry]) => [name, entry.versions[0].sha256]));
	for (const name of local.keys())
		await a2Fixture(ctx, local, name).catch((error) =>
			step(`A2 ${name}: aborted`, false, { error: String(error?.stack ?? error).slice(0, 1200) }),
		);
}
