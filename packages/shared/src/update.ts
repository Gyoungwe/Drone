/** 自动更新状态（main → renderer，app:updateEvent 通道）。
    available 的 manual=true 表示当前构建无法自动安装（mac adhoc/未签名，Squirrel 签名校验不过），
    renderer 不应触发下载，点击改为跳 GitHub release 页手动下载。
    kind="core" 表示免安装核心包热更新；kind="shell" 表示需要完整壳体安装包升级。 */
export type UpdateKind = "core" | "shell";

export type UpdateState =
	| { phase: "checking" }
	| { phase: "available"; version: string; manual: boolean; kind?: UpdateKind }
	| { phase: "not-available" }
	| { phase: "downloading"; version: string; percent: number; kind?: UpdateKind }
	| { phase: "downloaded"; version: string; kind?: UpdateKind; autoRestartPending?: boolean }
	| { phase: "error"; message: string };
