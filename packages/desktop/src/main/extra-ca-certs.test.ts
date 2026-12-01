// @vitest-environment node
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, get, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { applyExtraCaCerts, type CaTrustStore, EXTRA_CA_ENV, MAX_EXTRA_CA_BYTES } from "./extra-ca-certs";

/** stat 与读取之间的替换窗口：statSync 返回后执行一次 afterStat */
const race = vi.hoisted(() => ({ afterStat: undefined as (() => void) | undefined }));
vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs")>();
	const statSync = (path: string) => {
		const stat = fs.statSync(path);
		const swap = race.afterStat;
		race.afterStat = undefined;
		swap?.();
		return stat;
	};
	return { ...fs, statSync };
});

const dir = mkdtempSync(join(tmpdir(), "drone-extra-ca-"));
const certPath = join(dir, "ca.pem");
const keyPath = join(dir, "ca-key.pem");

/** 一次性自签证书（同时作 CA 与 127.0.0.1 服务证书），只存在于本次测试的临时目录 */
function generateSelfSignedCert(): void {
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-keyout",
			keyPath,
			"-out",
			certPath,
			"-days",
			"1",
			"-subj",
			"/CN=Drone T683 test CA",
			"-addext",
			"subjectAltName=DNS:localhost,IP:127.0.0.1",
		],
		{ stdio: "ignore" },
	);
}

function fakeStore(initial: string[] = ["builtin"]): CaTrustStore & { certs: string[] } {
	const store = {
		certs: initial,
		current: () => store.certs,
		replace: (certs: string[]) => {
			store.certs = certs;
		},
	};
	return store;
}

const fakeLog = () => ({ info: vi.fn(), warn: vi.fn() });

beforeAll(generateSelfSignedCert);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("applyExtraCaCerts", () => {
	it("合法 PEM（含多张与注释行）并入默认信任，并把 NODE_EXTRA_CA_CERTS 设回同一路径", () => {
		const pem = readFileSync(certPath, "utf8");
		const bundle = join(dir, "bundle.pem");
		writeFileSync(bundle, `# corporate proxy\n${pem}\n${pem}`);
		const env: NodeJS.ProcessEnv = { [EXTRA_CA_ENV]: bundle };
		const store = fakeStore();
		const log = fakeLog();
		expect(applyExtraCaCerts(env, store, log)).toBe(true);
		expect(store.certs).toHaveLength(3);
		expect(store.certs[0]).toBe("builtin");
		expect(store.certs[1]).toContain("-----BEGIN CERTIFICATE-----");
		expect(env.NODE_EXTRA_CA_CERTS).toBe(bundle);
		expect(log.info).toHaveBeenCalledOnce();
		expect(log.warn).not.toHaveBeenCalled();
	});

	const rejected: [string, () => string, RegExp][] = [
		["不存在", () => join(dir, "missing.pem"), /ENOENT/],
		["目录", makeDir, /不是普通文件/],
		["超大", () => writeTemp("big.pem", "a".repeat(MAX_EXTRA_CA_BYTES + 1)), /超过/],
		["非 PEM", () => writeTemp("plain.txt", "not a certificate\n"), /没有 PEM 证书/],
		[
			"PEM 外壳但内容损坏",
			() => writeTemp("broken.pem", "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n"),
			/./,
		],
		["相对路径", () => "ca.pem", /不是绝对路径/],
	];

	it.each(rejected)("%s：不并入、不设 NODE_EXTRA_CA_CERTS、写一条告警", (_label, makePath, reason) => {
		const env: NodeJS.ProcessEnv = { [EXTRA_CA_ENV]: makePath() };
		const store = fakeStore();
		const log = fakeLog();
		expect(applyExtraCaCerts(env, store, log)).toBe(false);
		expect(store.certs).toEqual(["builtin"]);
		expect(env.NODE_EXTRA_CA_CERTS).toBeUndefined();
		expect(log.warn).toHaveBeenCalledOnce();
		expect(log.warn.mock.calls[0]?.[1]).toMatchObject({
			path: env[EXTRA_CA_ENV],
			reason: expect.stringMatching(reason),
		});
	});

	it.each([undefined, ""])("变量为 %j 时什么都不做", (value) => {
		const env: NodeJS.ProcessEnv = value === undefined ? {} : { [EXTRA_CA_ENV]: value };
		const before = { ...env };
		const store = { current: vi.fn(), replace: vi.fn() };
		const log = fakeLog();
		expect(applyExtraCaCerts(env, store, log)).toBe(false);
		expect(store.current).not.toHaveBeenCalled();
		expect(store.replace).not.toHaveBeenCalled();
		expect(log.info).not.toHaveBeenCalled();
		expect(log.warn).not.toHaveBeenCalled();
		expect(env).toEqual(before);
	});
});

describe("applyExtraCaCerts 读取边界", () => {
	it("私钥块不算证书：只有私钥时拒绝，与证书混在一起时只并入证书，日志不带文件内容", () => {
		const key = readFileSync(keyPath, "utf8");
		const onlyKey = fakeLog();
		expect(applyExtraCaCerts({ [EXTRA_CA_ENV]: keyPath }, fakeStore(), onlyKey)).toBe(false);
		expect(onlyKey.warn.mock.calls[0]?.[1]).toMatchObject({ reason: expect.stringMatching(/没有 PEM 证书/) });

		const mixed = writeTemp("mixed.pem", `garbage\n${key}\n${readFileSync(certPath, "utf8")}`);
		const store = fakeStore();
		const log = fakeLog();
		expect(applyExtraCaCerts({ [EXTRA_CA_ENV]: mixed }, store, log)).toBe(true);
		expect(store.certs).toHaveLength(2);
		const logged = JSON.stringify([...onlyKey.warn.mock.calls, ...log.info.mock.calls]);
		expect(store.certs.join("")).not.toContain("PRIVATE KEY");
		expect(logged).not.toMatch(/PRIVATE KEY|BEGIN CERTIFICATE/);
	});

	it.skipIf(process.platform === "win32")("stat 之后文件被换成 FIFO：不卡住启动，按非普通文件拒绝", () => {
		const path = writeTemp("swapped.pem", readFileSync(certPath, "utf8"));
		const fifo = join(dir, "swap.fifo");
		execFileSync("mkfifo", [fifo]);
		race.afterStat = () => renameSync(fifo, path);
		const env: NodeJS.ProcessEnv = { [EXTRA_CA_ENV]: path };
		const store = fakeStore();
		const log = fakeLog();
		expect(applyExtraCaCerts(env, store, log)).toBe(false);
		expect(store.certs).toEqual(["builtin"]);
		expect(env.NODE_EXTRA_CA_CERTS).toBeUndefined();
		expect(log.warn.mock.calls[0]?.[1]).toMatchObject({ reason: expect.stringMatching(/不是普通文件/) });
	});
});

function makeDir(): string {
	const path = join(dir, "a-dir");
	mkdirSync(path, { recursive: true });
	return path;
}

function writeTemp(name: string, content: string): string {
	const path = join(dir, name);
	writeFileSync(path, content);
	return path;
}

function restoreEnv(key: string, value: string | undefined): void {
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

function httpsGet(url: string): Promise<string> {
	return new Promise((resolve, reject) => {
		get(url, { agent: false }, (res) => {
			let body = "";
			res.on("data", (chunk) => {
				body += chunk;
			});
			res.on("end", () => resolve(body));
		}).on("error", reject);
	});
}

/** 集成：本机一次性 CA 起 TLS 服务；用真实 Node 默认信任库与 process.env，测完全部还原 */
describe("DRONE_EXTRA_CA_CERTS 接到真实 TLS", () => {
	const originalDefault = getCACertificates("default");
	const originalEnv = { extra: process.env[EXTRA_CA_ENV], node: process.env.NODE_EXTRA_CA_CERTS };
	let server: Server;
	let url = "";

	beforeAll(async () => {
		delete process.env[EXTRA_CA_ENV];
		delete process.env.NODE_EXTRA_CA_CERTS;
		server = createServer({ key: readFileSync(keyPath), cert: readFileSync(certPath) }, (_req, res) =>
			res.end("ok"),
		);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		url = `https://127.0.0.1:${(server.address() as AddressInfo).port}/`;
	});

	afterAll(async () => {
		setDefaultCACertificates(originalDefault);
		restoreEnv(EXTRA_CA_ENV, originalEnv.extra);
		restoreEnv("NODE_EXTRA_CA_CERTS", originalEnv.node);
		await new Promise((resolve) => server.close(resolve));
	});

	it("没设变量时主进程请求被拒（自签证书不受信任）", async () => {
		expect(applyExtraCaCerts(process.env)).toBe(false);
		await expect(httpsGet(url)).rejects.toThrow(/self[- ]signed/i);
		await expect(fetch(url)).rejects.toThrow();
	});

	it("设了变量后主进程 https 与 fetch 成功，子进程继承 NODE_EXTRA_CA_CERTS 并能连上", async () => {
		process.env[EXTRA_CA_ENV] = certPath;
		expect(applyExtraCaCerts(process.env)).toBe(true);
		expect(await httpsGet(url)).toBe("ok");
		expect(await (await fetch(url)).text()).toBe("ok");

		const child = [
			"const https = require('node:https');",
			"https.get(process.argv[1], { agent: false }, (res) => {",
			"  let body = ''; res.on('data', (c) => (body += c));",
			"  res.on('end', () => console.log(JSON.stringify({ env: process.env.NODE_EXTRA_CA_CERTS, body })));",
			"}).on('error', (e) => { console.error(e.message); process.exit(1); });",
		].join("\n");
		const { stdout } = await promisify(execFile)(process.execPath, ["-e", child, url]);
		expect(JSON.parse(stdout)).toEqual({ env: certPath, body: "ok" });
	});
});
