/** Packaged-app drivers for the P7 acceptance: isolated launch, CDP, loopback model/registry, kill -0 readback. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { closeSync, openSync, readFileSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export { delay };

export const sha256 = async (path) =>
	createHash("sha256")
		.update(await readFile(path))
		.digest("hex");

export async function writeJson(path, value) {
	await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

export async function waitFor(read, label, timeout = 30_000, interval = 200) {
	const deadline = Date.now() + timeout;
	while (Date.now() < deadline) {
		const value = await Promise.resolve()
			.then(read)
			.catch(() => undefined);
		if (value) return value;
		await delay(interval);
	}
	throw new Error(`${label} did not happen within ${timeout}ms`);
}

/** `kill -0` readback: the OS answer, not the app's own report. */
export function pidState(pid) {
	try {
		process.kill(pid, 0);
		return "alive";
	} catch (error) {
		return error.code;
	}
}

export function psRows(filter) {
	const out = execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" });
	return out
		.split("\n")
		.map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/u))
		.filter(Boolean)
		.map(([, pid, ppid, command]) => ({ pid: Number(pid), ppid: Number(ppid), command }))
		.filter(filter);
}

/** Plugin workers are the bundled Node runtime started by the app, never a system Node. */
export function pluginWorkers(appPid) {
	return psRows((row) => row.ppid === appPid && row.command.includes("/Contents/Resources/plugin-runtime/"));
}

export async function isolatedRoot(parent, label) {
	const root = join(parent, label);
	const dirs = Object.fromEntries(
		["home", "profile", "agent", "project", "tmp", "npm-cache"].map((name) => [name, join(root, name)]),
	);
	for (const path of Object.values(dirs)) await mkdir(path, { recursive: true });
	return { root, ...dirs };
}

/** Loopback OpenAI-compatible SSE model. Logs request metadata only, never message text. */
export async function startModel(reply) {
	const requests = [];
	const server = createHttpServer((request, response) => {
		if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
			response.statusCode = 404;
			response.end("not found");
			return;
		}
		let body = "";
		request.on("data", (chunk) => {
			body += chunk;
		});
		request.on("end", async () => {
			const payload = JSON.parse(body || "{}");
			requests.push({
				at: new Date().toISOString(),
				model: payload.model,
				messages: payload.messages?.length,
			});
			response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			const text = reply(requests.length);
			const words = text.split(/(?<= )/u);
			for (const [index, word] of words.entries()) {
				const delta = index === 0 ? { role: "assistant", content: word } : { content: word };
				const last = index === words.length - 1;
				const chunk = { id: "p7", object: "chat.completion.chunk", created: 0, model: payload.model };
				response.write(
					`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta, finish_reason: last ? "stop" : null }] })}\n\n`,
				);
				await delay(40);
			}
			response.end("data: [DONE]\n\n");
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return { url: `http://127.0.0.1:${server.address().port}/v1`, requests, close: () => closeServer(server) };
}

export async function writeModelConfig(agent, modelUrl) {
	const model = { id: "p7-loopback", name: "P7 loopback", api: "openai-completions", contextWindow: 16_384 };
	const providers = {
		p7loop: { baseUrl: modelUrl, apiKey: "p7-loopback-fixture", models: [{ ...model, maxTokens: 256 }] },
	};
	await writeJson(join(agent, "models.json"), { providers });
	await writeJson(join(agent, "settings.json"), { defaultProvider: "p7loop", defaultModel: "p7-loopback" });
}

/** Loopback registry: verified local tarballs win; everything else is a logged read-only upstream GET. */
export async function startRegistry(local, upstream) {
	const log = [];
	const server = createHttpServer(async (request, response) => {
		const base = `http://127.0.0.1:${server.address().port}`;
		const path = decodeURIComponent(request.url ?? "/");
		const name = path.slice(1).split("/-/")[0];
		const entry = local.get(name);
		try {
			if (entry && !path.includes("/-/")) {
				const versions = Object.fromEntries(
					entry.versions.map(({ version, manifest }) => [
						version,
						{ ...manifest, dist: { tarball: `${base}/${name}/-/${version}.tgz`, shasum: undefined } },
					]),
				);
				log.push({ path, source: "local" });
				response.setHeader("content-type", "application/json");
				response.end(JSON.stringify({ name, versions, "dist-tags": { latest: entry.latest } }));
				return;
			}
			const version = entry && path.match(/\/-\/(.+)\.tgz$/u)?.[1];
			const tarball = version && entry.versions.find((row) => row.version === version);
			if (tarball) {
				log.push({ path, source: "local", sha256: tarball.sha256 });
				response.setHeader("content-type", "application/octet-stream");
				response.end(await readFile(tarball.file));
				return;
			}
			const upstreamResponse = await fetch(`${upstream}${request.url}`, { method: "GET" });
			log.push({ path, source: "upstream", status: upstreamResponse.status });
			response.statusCode = upstreamResponse.status;
			response.setHeader("content-type", upstreamResponse.headers.get("content-type") ?? "application/json");
			const text = Buffer.from(await upstreamResponse.arrayBuffer());
			const isMetadata = !path.includes("/-/") && upstreamResponse.ok;
			response.end(isMetadata ? text.toString("utf8").replaceAll(upstream, base) : text);
		} catch (error) {
			log.push({ path, source: "error", error: String(error) });
			response.statusCode = 502;
			response.end(String(error));
		}
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return { url: `http://127.0.0.1:${server.address().port}/`, log, close: () => closeServer(server) };
}

async function closeServer(server) {
	server.closeAllConnections?.();
	server.close();
	await once(server, "close").catch(() => undefined);
}

async function freePort() {
	const server = createNetServer();
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address();
	await new Promise((done) => server.close(done));
	return port;
}

/** Launch one packaged bundle with no inherited credentials, profile or Pi directory. */
export async function launchApp(bundle, dirs, extraEnv = {}, extraArgs = []) {
	const port = await freePort();
	const logPath = join(dirs.root, `launch-${Date.now()}.log`);
	const logFd = openSync(logPath, "w", 0o600);
	const env = {
		PATH: process.env.PATH || "/usr/bin:/bin",
		HOME: dirs.home,
		USER: "drone-fixture",
		LOGNAME: "drone-fixture",
		LANG: "en_US.UTF-8",
		TMPDIR: dirs.tmp,
		NPM_CONFIG_CACHE: dirs["npm-cache"],
		npm_config_cache: dirs["npm-cache"],
		PI_CODING_AGENT_DIR: dirs.agent,
		...extraEnv,
	};
	const args = [`--user-data-dir=${dirs.profile}`, "--enable-logging=stderr"];
	args.push("--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${port}`, ...extraArgs);
	const child = spawn(join(bundle, "Contents/MacOS/Drone"), args, {
		cwd: dirs.project,
		stdio: ["ignore", logFd, logFd],
		env,
	});
	child.once("exit", () => closeSync(logFd));
	const app = { child, pid: child.pid, logPath, port };
	const target = await waitFor(
		async () => {
			if (child.exitCode !== null) throw new Error(`app exited early (${child.exitCode})`);
			const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
			return list.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
		},
		"Packaged renderer debugger",
		45_000,
	).catch((error) => {
		// A bundle that never shows a renderer is still running; end it here, the caller never got its handle.
		child.kill("SIGKILL");
		throw error;
	});
	return Object.assign(app, await connectCdp(target.webSocketDebuggerUrl));
}

async function connectCdp(url) {
	const socket = new WebSocket(url);
	await once(socket, "open");
	const pending = new Map();
	const counter = { id: 0 };
	socket.addEventListener("message", (event) => {
		const message = JSON.parse(event.data);
		const request = pending.get(message.id);
		if (!request) return;
		pending.delete(message.id);
		if (message.error) request.reject(new Error(message.error.message));
		else request.resolve(message.result);
	});
	const call = (method, params = {}, timeout = 60_000) =>
		new Promise((resolve, reject) => {
			const id = ++counter.id;
			const timer = setTimeout(() => {
				pending.delete(id);
				reject(new Error(`${method} timed out`));
			}, timeout);
			pending.set(id, {
				resolve: (value) => resolve(value, clearTimeout(timer)),
				reject: (error) => reject(error, clearTimeout(timer)),
			});
			socket.send(JSON.stringify({ id, method, params }));
		});
	const evaluate = async (expression, timeout) => {
		const params = { expression, awaitPromise: true, returnByValue: true, userGesture: true };
		const result = await call("Runtime.evaluate", params, timeout);
		if (result.exceptionDetails)
			throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
		return result.result.value;
	};
	const api = (method, ...args) =>
		evaluate(`window.pi.${method}(${args.map((a) => JSON.stringify(a)).join(",")})`);
	const screenshot = async (path) => {
		const { data } = await call("Page.captureScreenshot", { format: "png" });
		await writeFile(path, Buffer.from(data, "base64"));
		return path;
	};
	return { call, evaluate, api, screenshot, closeCdp: () => socket.close() };
}

export async function waitWorkbench(app) {
	const visible =
		"Boolean(window.pi && !document.getElementById('splash') && document.querySelector('[data-testid=workbench-nav]')?.getBoundingClientRect().width > 0)";
	await waitFor(() => app.evaluate(visible), "Workbench after splash", 60_000);
}

/** Send through the real composer and wait for the streamed assistant reply in the DOM. */
const clickButton = (app, label) =>
	app.evaluate(
		`[...document.querySelectorAll("button")].find((b) => b.textContent.trim().startsWith(${JSON.stringify(label)})).click()`,
	);

/** Pick the project from the sidebar and open a new draft; the folder picker itself is an OS panel. */
export async function openProjectDraft(app, cwd) {
	const name = cwd.split("/").at(-1);
	const seeded = `localStorage.setItem("pi-desktop.projects", ${JSON.stringify(JSON.stringify([cwd]))}); setTimeout(() => location.reload(), 0)`;
	await app.evaluate(seeded);
	await delay(1000);
	await waitWorkbench(app);
	await waitFor(() => clickButton(app, name).then(() => true), `Project ${name} in sidebar`);
	await waitFor(() => clickButton(app, "新建会话").then(() => true), "New session button");
	await waitFor(
		() => app.evaluate(`Boolean(document.querySelector('[data-testid="composer-input"]'))`),
		"Composer",
	);
}

/** Type and send through the real composer, then wait for the streamed reply in the transcript. */
export async function chatThroughComposer(app, text, expected) {
	const typed = `(() => { const input = document.querySelector('[data-testid="composer-input"]'); input.focus(); return document.execCommand("insertText", false, ${JSON.stringify(text)}); })()`;
	assert.equal(await app.evaluate(typed), true);
	await waitFor(
		() => app.evaluate(`!document.querySelector('[data-testid="composer-send"]')?.disabled`),
		"Enabled send button",
	);
	await app.evaluate(`document.querySelector('[data-testid="composer-send"]').click()`);
	const read = "document.querySelector('main')?.innerText ?? document.body.innerText";
	await waitFor(
		async () => (await app.evaluate(read)).includes(expected),
		`Assistant reply ${expected}`,
		60_000,
	);
	return app.evaluate(read);
}

export async function sessionFiles(agent) {
	const root = join(agent, "sessions");
	const entries = await readdir(root, { recursive: true }).catch(() => []);
	return entries
		.filter((entry) => entry.endsWith(".jsonl") && !entry.includes("traces"))
		.map((e) => join(root, e));
}

/** Registry entry from verified release tarballs: metadata comes from each archive's own package.json. */
export async function localPackage(files, latest) {
	const versions = [];
	for (const file of files) {
		const manifest = JSON.parse(
			execFileSync("tar", ["-xOzf", file, "package/package.json"], { encoding: "utf8" }),
		);
		versions.push({ version: manifest.version, manifest, file, sha256: await sha256(file) });
	}
	return { name: versions[0].manifest.name, entry: { latest: latest ?? versions.at(-1).version, versions } };
}

export function registryEnv(url) {
	return {
		NPM_CONFIG_REGISTRY: url,
		npm_config_registry: url,
		npm_config_audit: "false",
		npm_config_fund: "false",
	};
}

/** The app's own log lines that match, trimmed, as evidence next to the OS readback. */
export function logLines(path, pattern, limit = 12) {
	const lines = readFileSync(path, "utf8").split("\n");
	return lines
		.filter((line) => pattern.test(line) && !line.trimStart().startsWith("at "))
		.slice(-limit)
		.map((l) => l.slice(0, 240));
}
