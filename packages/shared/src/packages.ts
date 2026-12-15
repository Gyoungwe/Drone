/** pi.dev 社区包目录（packages 页）跨进程类型 */

/** npm 不在 PATH 上的错误哨兵（backend 抛出、renderer 映射为 i18n 文案；IPC 只保留 message，故放 message 前缀） */
export const NPM_NOT_FOUND_SENTINEL = "DRONE_NPM_NOT_FOUND";

export type CatalogPackageType = "extension" | "skill" | "prompt" | "theme";

/** 目录中的一个包（从 pi.dev/packages SSR HTML 解析，非官方 JSON API） */
export interface CatalogPackage {
	name: string;
	description: string;
	author: string;
	/** data-package-types 空格分隔；无标记时为 ["package"] */
	types: string[];
	/** 月下载量 */
	downloads: number;
	/** 更新时间（ms epoch） */
	updatedAt: number;
	/** 安装源（npm:<name>，对应 pi install npm:<name>） */
	installSource: string;
}

/** 启发式识别提供 subagent 能力的社区包（安装提醒，不作为安全边界）。 */
export function isSubagentPackage(pkg: Pick<CatalogPackage, "name" | "description">): boolean {
	return /sub-?agent/i.test(`${pkg.name} ${pkg.description}`);
}

export interface CatalogSearchResult {
	packages: CatalogPackage[];
	/** 全量匹配总数（分页用） */
	total: number;
	page: number;
	pageSize: number;
}

/** 已配置的包（settings.json 里的安装记录，用于「已安装」态匹配） */
export interface ConfiguredPackageInfo {
	source: string;
	scope: "user" | "project";
}

/** A package operation's effective boundary for the owner that loads it. */
export type PackageLifecycleEffect = "current-session" | "app-restart";

export type PackageLifecycleOperation = "install" | "update" | "rollback" | "remove";

export type PackageLifecycleStatus = "succeeded" | "failed";

/** Stable lifecycle phases used by the market UI and acceptance receipts. */
export type PackageLifecycleEventType =
	| "staged"
	| "verified"
	| "enabled"
	| "disabled"
	| "drained"
	| "reloaded"
	| "reload_deferred"
	| "rolled_back"
	| "failed";

export interface PackageLifecycleEvent {
	type: PackageLifecycleEventType;
	at: number;
	/** Session id is included only for session-boundary events. */
	sessionId?: string;
	detail?: string;
}

export interface PackageLifecycleError {
	/** Machine-readable code suitable for UI copy and acceptance checks. */
	code: "invalid-source" | "builtin" | "not-installed" | "unavailable" | "operation-failed";
	message: string;
	/** Whether retrying the same operation may succeed without changing input. */
	retryable: boolean;
}

/** Structured result returned by package install/update/remove IPC methods. */
export interface PackageLifecycleReceipt {
	operation: PackageLifecycleOperation;
	packageName: string;
	source: string;
	scope: "user" | "project";
	status: PackageLifecycleStatus;
	effect: PackageLifecycleEffect;
	/** Observed package version when the host can read the staged install. */
	version?: string;
	previousVersion?: string;
	events: PackageLifecycleEvent[];
	error?: PackageLifecycleError;
	/** Session ids reloaded or intentionally deferred at the boundary. */
	reloadedSessionIds?: string[];
	deferredSessionIds?: string[];
}

export interface SessionPackageVersion {
	packageName: string;
	scope: ConfiguredPackageInfo["scope"];
	currentVersion?: string;
	/** Null represents a removal at the next session boundary. */
	nextSessionVersion?: string | null;
}

export function isPackageName(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length <= 214 &&
		/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/iu.test(value)
	);
}

export function npmPackageName(source: string): string | undefined {
	if (!source.startsWith("npm:")) return undefined;
	const name = source.slice(4).match(/^(@[^/]+\/[^@]+|[^@]+)(?:@.+)?$/u)?.[1];
	return isPackageName(name) ? name : undefined;
}

export function isPackageVersion(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length <= 128 &&
		/^\d+\.\d+\.\d+(?:-[\dA-Za-z.-]+)?(?:\+[\dA-Za-z.-]+)?$/u.test(value)
	);
}

export function packageLifecycleForReview(
	receipt: PackageLifecycleReceipt,
): PackageLifecycleReceipt | undefined {
	const { operation, packageName, scope, status, effect, version, previousVersion, events, error } = receipt;
	if (!isPackageName(packageName) || npmPackageName(receipt.source) !== packageName) return undefined;
	const steps = events
		.filter((event, index) => event.type !== events[index + 1]?.type)
		.slice(-32)
		.map(({ type, at }) => ({ type, at }));
	return {
		operation,
		packageName,
		source: `npm:${packageName}`,
		scope,
		status,
		effect,
		...(isPackageVersion(version) ? { version } : {}),
		...(isPackageVersion(previousVersion) ? { previousVersion } : {}),
		events: steps,
		...(error
			? { error: { code: error.code, retryable: error.retryable, message: "Package operation failed" } }
			: {}),
	};
}

/** Numeric semver comparison (pre-release tags sort before the release). */
export function compareVersions(a: string, b: string): number {
	const parse = (value: string) => {
		const [core = "", pre] = value.replace(/^v/u, "").split("-", 2);
		return { parts: core.split(".").map((part) => Number.parseInt(part, 10) || 0), pre };
	};
	const left = parse(a);
	const right = parse(b);
	for (let index = 0; index < 3; index++) {
		const diff = (left.parts[index] ?? 0) - (right.parts[index] ?? 0);
		if (diff !== 0) return Math.sign(diff);
	}
	if (left.pre && !right.pre) return -1;
	if (!left.pre && right.pre) return 1;
	return 0;
}

/** Where a third-party Pi package comes from when it is not installed from npm. */
export type PackageSourceRequest =
	| { kind: "git"; url: string; ref?: string }
	| { kind: "local"; path: string };

interface PackageSourceIdentity {
	packageName: string;
	version?: string;
	kind: "git" | "local";
	/** Normalized git URL or absolute local path. */
	source: string;
	ref?: string;
	/** Resolved git commit (git sources only). */
	commit?: string;
	/** SHA-256 over the staged files (excluding `.git`; git also excludes installed `node_modules`). */
	contentSha256: string;
	/** Value to pass back as `integrity`: the commit for git, `contentSha256` for local. */
	integrity: string;
}

/** What the user confirms before `installPluginSource`; `integrity` binds the confirmation to these files. */
export interface PackageSourcePreview extends PackageSourceIdentity {
	description?: string;
	/** Declared `pi.extensions` (or conventional `extensions/` files) — the code that will run. */
	extensions: string[];
	skills: string[];
	/** Runtime `dependencies` that will be installed with `--ignore-scripts` (git only). */
	dependencies: string[];
	files: number;
	bytes: number;
	/** An installed package already uses this name; installing is refused. */
	conflict: ConfiguredPackageInfo | null;
}

/** Durable integrity record of a git/local package staged under the app-owned source root. */
export interface PackageSourceRecord extends PackageSourceIdentity {
	installPath: string;
	installedAt: string;
}

export interface PackageSourceInstallResult {
	receipt: PackageLifecycleReceipt;
	/** Present only when the install succeeded and the record was read back. */
	record?: PackageSourceRecord;
}

export interface ThirdPartyNpmUpdateInfo {
	source: string;
	packageName: string;
	scope: "user" | "project";
	currentVersion: string | null;
	latestVersion: string | null;
	updateAvailable: boolean;
	error?: string;
}

export interface ThirdPartyNpmUpdateResult {
	receipt: PackageLifecycleReceipt;
	previousVersion?: string;
	version?: string;
	configured: ConfiguredPackageInfo[];
}
