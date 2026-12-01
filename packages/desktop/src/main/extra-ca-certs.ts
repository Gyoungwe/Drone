import { X509Certificate } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, type Stats, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { createLogger, type Logger } from "@drone/backend";

/**
 * 打包态开了 Electron fuses（T668）：Node 不再读 `NODE_EXTRA_CA_CERTS`，还会把它从环境里删掉。
 * 公司/学校 TLS 代理后的用户改设 `DRONE_EXTRA_CA_CERTS`：宿主在这里把证书并入默认信任，
 * 再把 `NODE_EXTRA_CA_CERTS` 设回同一路径，让插件运行时、agent 的 bash、npm、MCP 继承。
 * 变量没设时什么都不做；读取或校验失败只记日志，不并入，应用照常启动。
 */

export const EXTRA_CA_ENV = "DRONE_EXTRA_CA_CERTS";
export const MAX_EXTRA_CA_BYTES = 1024 * 1024;
const PEM_CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

/** Node 进程级默认信任库（测试注入假实现） */
export interface CaTrustStore {
	current(): string[];
	replace(certs: string[]): void;
}

const nodeTrustStore: CaTrustStore = {
	current: () => getCACertificates("default"),
	replace: (certs) => setDefaultCACertificates(certs),
};

function assertRegularWithinLimit(stat: Stats): void {
	if (!stat.isFile()) throw new Error("不是普通文件");
	if (stat.size > MAX_EXTRA_CA_BYTES) throw new Error(`文件超过 ${MAX_EXTRA_CA_BYTES} 字节`);
}

/** 读取至多上限 + 1 字节。非阻塞打开后对同一 fd 再校验：stat 与打开之间被换成 FIFO/设备/大文件也不会卡住或读爆启动 */
function readBounded(path: string): Buffer {
	const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
	try {
		assertRegularWithinLimit(fstatSync(fd));
		const buffer = Buffer.alloc(MAX_EXTRA_CA_BYTES + 1);
		let length = 0;
		let read: number;
		do {
			read = readSync(fd, buffer, length, buffer.length - length, null);
			length += read;
		} while (read > 0 && length < buffer.length);
		if (length > MAX_EXTRA_CA_BYTES) throw new Error(`文件超过 ${MAX_EXTRA_CA_BYTES} 字节`);
		return buffer.subarray(0, length);
	} finally {
		closeSync(fd);
	}
}

/** 读取并校验证书文件：绝对路径、普通文件、不超过上限、至少一张且每张都能解析的 PEM 证书 */
export function readExtraCaCertificates(path: string): string[] {
	if (!isAbsolute(path)) throw new Error("不是绝对路径");
	// 先 stat 再打开：直接指向 FIFO/设备/目录时不打开它
	assertRegularWithinLimit(statSync(path));
	const blocks = readBounded(path).toString("utf8").match(PEM_CERTIFICATE) ?? [];
	if (blocks.length === 0) throw new Error("没有 PEM 证书");
	return blocks.map((pem) => new X509Certificate(pem).toString());
}

/** 按 `DRONE_EXTRA_CA_CERTS` 并入额外 CA；返回是否并入 */
export function applyExtraCaCerts(
	env: NodeJS.ProcessEnv,
	store: CaTrustStore = nodeTrustStore,
	log: Pick<Logger, "info" | "warn"> = createLogger("extra-ca-certs"),
): boolean {
	const path = env[EXTRA_CA_ENV];
	if (!path) return false;
	let certs: string[];
	try {
		certs = readExtraCaCertificates(path);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		log.warn(`${EXTRA_CA_ENV} 未生效，未并入任何证书`, { path, reason });
		return false;
	}
	store.replace([...store.current(), ...certs]);
	env.NODE_EXTRA_CA_CERTS = path;
	log.info(`${EXTRA_CA_ENV} 已并入默认信任`, { path, certificates: certs.length });
	return true;
}
