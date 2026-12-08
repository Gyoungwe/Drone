import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { ProjectTrustState, TrustOption, TrustRequest } from "@drone/shared";
import {
	type DefaultProjectTrust,
	hasTrustRequiringProjectResources,
	type ProjectTrustStore,
	type ProjectTrustUpdate,
} from "../session-engine/sdk";

/** 信任选项（含写 trust.json 所需的 updates；key 发给 renderer 展示） */
export interface TrustOptionInternal {
	key: TrustOption["key"];
	trusted: boolean;
	updates: ProjectTrustUpdate[];
}

/** trust.json key 与 CLI 对齐：realpath 解析符号链接（如 macOS /tmp → /private/tmp） */
function canonicalize(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/**
 * 信任选项：刻意从 CLI 的五选项精简为两个（信任/不信任，均落 trust.json）。
 * 「仅本次」不落盘，在 draft 拉斜杠命令 + 建会话都要查信任的流程里语义会崩
 * （每次进入都重问）且场景极少；信任父目录可用直接选择上层目录替代。
 */
export function buildTrustOptions(cwd: string): TrustOptionInternal[] {
	const trustPath = canonicalize(resolve(cwd));
	return [
		{ key: "trust", trusted: true, updates: [{ path: trustPath, decision: true }] },
		{ key: "deny", trusted: false, updates: [{ path: trustPath, decision: false }] },
	];
}

export interface ResolveTrustOptions {
	cwd: string;
	trustStore: ProjectTrustStore;
	defaultProjectTrust: DefaultProjectTrust;
	/** 缺省（无 UI）时 ask 一律视为不信任，与 CLI print/json 模式一致 */
	askUser?: (cwd: string, options: TrustOptionInternal[]) => Promise<number | undefined>;
}

/** 只读的信任现状（与 host-api 的 ProjectTrustState 同形） */
export type ProjectTrustReading = ProjectTrustState;

/**
 * 不询问地读出信任现状，判定顺序对齐 Pi 1.6 起的 resolveProjectTrusted（1.7 仍未从入口导出，
 * core/project-trust.js）：没有受保护资源时也以保存过的决定为准（保存过「不信任」就不信任），
 * 没决定才默认信任；有受保护资源时按保存的决定 → defaultProjectTrust，「ask」未决视为不信任。
 */
export function readProjectTrust(
	options: Pick<ResolveTrustOptions, "cwd" | "trustStore" | "defaultProjectTrust">,
): ProjectTrustReading {
	const { cwd, trustStore, defaultProjectTrust } = options;
	const decision = trustStore.get(cwd);
	const protectedResources = hasTrustRequiringProjectResources(cwd);
	const fallback = protectedResources ? defaultProjectTrust === "always" : true;
	return { trusted: decision ?? fallback, decision, protectedResources };
}

/**
 * 项目信任决策链，对齐 pi 的 resolveProjectTrusted（SDK 未导出，core/project-trust.js）。
 * 差异：CLI 支持 --approve 覆盖与扩展 project_trust 事件投票，桌面端无此两者。
 */
export async function resolveProjectTrust(options: ResolveTrustOptions): Promise<boolean> {
	const { cwd, askUser } = options;
	const reading = readProjectTrust(options);
	if (reading.decision !== null || !reading.protectedResources) return reading.trusted;
	if (options.defaultProjectTrust !== "ask") return reading.trusted;
	if (!askUser) return false;
	return (await askTrustAndSave(cwd, options.trustStore, askUser)) ?? false;
}

/**
 * 弹信任确认并落盘用户的选择；关闭 / 无效应答返回 undefined 且不写盘。
 * 这是唯一会改 trust.json 的路径：改信任一律经用户在信任窗里作答。
 */
export async function askTrustAndSave(
	cwd: string,
	trustStore: ProjectTrustStore,
	askUser: NonNullable<ResolveTrustOptions["askUser"]>,
): Promise<boolean | undefined> {
	const trustOptions = buildTrustOptions(cwd);
	const selected = await askUser(cwd, trustOptions);
	const option = selected === undefined ? undefined : trustOptions[selected];
	if (!option) return undefined;
	trustStore.setMany(option.updates);
	return option.trusted;
}

export type TrustResponder = (req: TrustRequest) => void;

let nextId = 0;

/**
 * 项目信任门控：决策需要用户输入时发 trust-request 事件并等待应答。
 * 应答为选项下标；用户关闭/取消（undefined）按不信任处理（与 CLI 一致）。
 */
export class TrustGate {
	private readonly pending = new Map<
		string,
		{ request: TrustRequest; optionCount: number; resolve: (answer: number | undefined) => void }
	>();
	/** 同一 cwd 的在途询问去重：选目录预检与会话创建可能并发触发，避免同项目弹两次 */
	private readonly inflightByCwd = new Map<string, Promise<number | undefined>>();

	constructor(private readonly onRequest: TrustResponder) {}

	ask(cwd: string, options: TrustOptionInternal[]): Promise<number | undefined> {
		const inflight = this.inflightByCwd.get(cwd);
		if (inflight) return inflight;
		const id = `trust-${nextId++}`;
		const promise = new Promise<number | undefined>((resolve) => {
			const request: TrustRequest = {
				id,
				cwd,
				options: options.map((o) => ({ key: o.key })),
			};
			this.pending.set(id, { request, optionCount: options.length, resolve });
			this.onRequest(request);
		});
		this.inflightByCwd.set(cwd, promise);
		void promise.then(() => this.inflightByCwd.delete(cwd));
		return promise;
	}

	respond(requestId: string, answer: number): void {
		const entry = this.pending.get(requestId);
		if (!entry) return;
		this.pending.delete(requestId);
		if (!Number.isInteger(answer) || answer < 0 || answer >= entry.optionCount) {
			entry.resolve(undefined);
			return;
		}
		entry.resolve(answer);
	}

	listPending(): TrustRequest[] {
		return [...this.pending.values()].map((entry) => entry.request);
	}

	dispose(): void {
		for (const entry of this.pending.values()) entry.resolve(undefined);
		this.pending.clear();
		this.inflightByCwd.clear();
	}
}
