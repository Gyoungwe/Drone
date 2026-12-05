import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { atomicWriteFile } from "../atomic-write";
import { createLogger } from "../log";

const log = createLogger("host-key");

/** 宿主签名密钥文件（程序数据目录下，由 0600 权限文件或可插拔 KeyProtector 保护）。 */
export const HOST_SIGNING_KEY_FILE = "host-signing-key.key";
const KEY_BYTES = 32;
const SIGNATURE = /^[0-9a-f]{64}$/;

/**
 * 密钥存储保护接口（组合根注入；后端不依赖 Electron，默认使用本机 0600 文件保护器，保留接口供测试/可插拔替换）。
 * Linux 上 `getSelectedStorageBackend()` 为 basic_text / unknown 时按不可用处理。
 */
export interface KeyProtector {
	isEncryptionAvailable(): boolean;
	encryptString(plainText: string): Buffer;
	decryptString(encrypted: Buffer): string;
	getSelectedStorageBackend?(): string;
}

/**
 * 本机 0600 文件保护器（对齐原生 Pi ~/.pi/agent/auth.json 安全模型，不触碰系统钥匙串）：
 * 依赖操作系统用户目录与 atomicWriteFile(..., { mode: 0o600 }) 权限隔离。
 */
export const localFileKeyProtector: KeyProtector = {
	isEncryptionAvailable: () => true,
	encryptString: (plainText: string) => Buffer.from(plainText, "utf8"),
	decryptString: (encrypted: Buffer) => encrypted.toString("utf8"),
	getSelectedStorageBackend: () => "local_file_0600",
};

export interface HostSigningKeyOptions {
	/** 密钥文件的位置（按需求值：组合根的程序数据目录）。 */
	file: () => string;
	/** 没有注入（纯 Node 宿主、测试）= 没有系统钥匙串，签名不可用。 */
	protector: () => KeyProtector | undefined;
	platform?: NodeJS.Platform;
	/** 每次读取或生成密钥之后（不论结果，含重置）调用；宿主借它补做启动时推迟的交接修补。不得抛错。 */
	onLoaded?: () => void;
}

/**
 * 宿主签名密钥（T666 / T802）：第一次需要时生成 32 字节随机密钥，经注入的 KeyProtector（桌面端默认本机
 * `0600` 权限文件保护器）原子写入程序数据目录；运行期间只在本进程内存里。对外只有「签名」与「核对」
 * （以及是否可用），不提供取出密钥的方法，不写日志、不经 IPC。用途按 `domain` 区分（交接记录、以后的跨启动确认各用各的前缀）。
 *
 * 安全口径：签名挡住在 Drone 之外随手改记录；依赖操作系统用户目录与 `0600` 文件权限隔离，
 * 不调用系统钥匙串，避免开源 ad-hoc 构建升级时反复弹出钥匙串授权框。
 */
export class HostSigningKey {
	// JS 私有字段：实例上没有任何属性或方法能拿到密钥本身。
	readonly #options: HostSigningKeyOptions;
	#loading: Promise<Loaded> | undefined;
	#key: Buffer | undefined;
	#state: SigningKeyState | undefined;
	#resetting: Promise<SigningKeyState> | undefined;

	constructor(options: HostSigningKeyOptions) {
		this.#options = options;
	}

	/** 签名是否可用（第一次调用时读取或生成密钥；不可用时整体关闭，不退化成不签名）。 */
	async available(): Promise<boolean> {
		return (await this.status()) === "ok";
	}

	/**
	 * 可用，或不可用的原因：没有可用的系统钥匙串 / 钥匙串可用但密钥文件解不开。第一次调用才碰钥匙串
	 * （可能弹系统授权框）；结果在本进程里记住，被拒一次不再重弹，直到用户在界面上重置。
	 */
	async status(): Promise<SigningKeyState> {
		this.#loading ??= this.#load();
		return (await this.#loading).state;
	}

	/**
	 * 不碰钥匙串的状态：已经读取过就是那次的结果；没有注入钥匙串时直接是 keychain-unavailable；
	 * 否则 unknown（启动、列出 bot、打开名册都只用它，不为它去探测钥匙串）。
	 */
	known(): SigningKeyState | "unknown" {
		if (this.#state) return this.#state;
		return this.#options.protector() ? "unknown" : "keychain-unavailable";
	}

	#load(): Promise<Loaded> {
		return loadKey(this.#options).then((loaded) => {
			this.#key = loaded.key;
			this.#state = loaded.state;
			this.#options.onLoaded?.();
			return loaded;
		});
	}

	/**
	 * 重置（用户在界面上二次确认后）：只在钥匙串可用、而密钥文件打不开时做，删掉旧密钥文件、生成新密钥；
	 * 密钥好好的或没有钥匙串时什么都不做、只回报状态。同时到达的几次重置合成一次。
	 * 用旧密钥签的记录随之全部核对不过（这是重置的代价，界面的确认框写明）。
	 * 进程在删掉旧文件之后、新文件改名到位之前被杀：下次启动没有密钥文件，照常生成新的（新文件是先写临时文件再改名）。
	 */
	reset(): Promise<SigningKeyState> {
		this.#resetting ??= this.#replaceUnreadable().finally(() => {
			this.#resetting = undefined;
		});
		return this.#resetting;
	}

	async #replaceUnreadable(): Promise<SigningKeyState> {
		const current = await this.status();
		if (current !== "key-unreadable") return current;
		const protector = this.#options.protector();
		if (!protector || !usable(protector, this.#options.platform ?? process.platform))
			return "keychain-unavailable";
		const file = this.#options.file();
		await rm(file, { force: true });
		this.#key = undefined;
		this.#state = undefined;
		this.#loading = this.#load();
		log.info("host signing key reset by the user");
		return (await this.#loading).state;
	}

	/** HMAC-SHA256（十六进制）。还没就绪或不可用时返回 undefined；调用方先 await available()。 */
	sign(domain: string, payload: string): string | undefined {
		const key = this.#key;
		return key ? createHmac("sha256", key).update(`${domain}\n${payload}`, "utf8").digest("hex") : undefined;
	}

	/** 核对签名：缺失、格式不对、不符或不可用都返回 false。 */
	verify(domain: string, payload: string, signature: unknown): boolean {
		const expected = this.sign(domain, payload);
		if (!expected || typeof signature !== "string" || !SIGNATURE.test(signature)) return false;
		return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(signature, "hex"));
	}
}

function usable(protector: KeyProtector, platform: NodeJS.Platform): boolean {
	if (!protector.isEncryptionAvailable()) return false;
	if (platform !== "linux") return true;
	const backend = protector.getSelectedStorageBackend?.();
	return backend !== "basic_text" && backend !== "unknown";
}

/** ok；没有可用的系统钥匙串；钥匙串可用但密钥文件读不了、解不开或写不进。 */
export type SigningKeyState = "ok" | "keychain-unavailable" | "key-unreadable";
interface Loaded {
	key: Buffer | undefined;
	state: SigningKeyState;
}

async function loadKey(options: HostSigningKeyOptions): Promise<Loaded> {
	const protector = options.protector();
	if (!protector || !usable(protector, options.platform ?? process.platform)) {
		log.warn("host signing unavailable: no usable system keychain");
		return { key: undefined, state: "keychain-unavailable" };
	}
	const file = options.file();
	try {
		const stored = await readFile(file).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return undefined;
			throw error;
		});
		if (!stored) return { key: await createKey(protector, file), state: "ok" };
		const decoded = protector.decryptString(stored);
		const key = Buffer.from(decoded, "base64");
		if (key.length !== KEY_BYTES || key.toString("base64") !== decoded) {
			throw new Error("unexpected key format");
		}
		return { key, state: "ok" };
	} catch (error) {
		// 读不了、解不开（钥匙串里的条目被删或换了、文件被改）或写不进：签名整体关闭，不覆盖已有文件。
		log.warn("host signing unavailable: the key file could not be opened or created", {
			error: error instanceof Error ? error.name : "error",
		});
		return { key: undefined, state: "key-unreadable" };
	}
}

/** 生成新密钥并原子写入（文件被删后也走这里：旧记录随之全部核对不过，这是预期行为）。 */
async function createKey(protector: KeyProtector, file: string): Promise<Buffer> {
	const key = randomBytes(KEY_BYTES);
	const sealed = protector.encryptString(key.toString("base64"));
	await atomicWriteFile(file, sealed, { mode: 0o600, dirMode: 0o700 });
	log.info("host signing key created");
	return key;
}
