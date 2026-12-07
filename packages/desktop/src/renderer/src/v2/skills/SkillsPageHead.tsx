import { getPi } from "../../api";
import { useI18nStore, useT } from "../../i18n";
import { V2Button } from "../primitives";
import { reportFailure } from "./skill-actions";

function inferHomeDir(
	mcpConfigPath: string | null | undefined,
	skillPaths: readonly string[],
): string | null {
	if (mcpConfigPath) {
		const m = /^(.+)[\\/]\.pi[\\/]agent[\\/]mcp\.json$/iu.exec(mcpConfigPath);
		if (m?.[1]) return m[1];
	}
	for (const p of skillPaths) {
		const m = /^(.+)[\\/](?:\.pi[\\/]agent|\.agents)[\\/]skills(?:[\\/]|$)/iu.exec(p);
		if (m?.[1]) return m[1];
	}
	return null;
}

function openStoragePath(
	displayPath: string,
	opts: { resolvedPath: string | null; cwd: string | null; mcpScope?: "user" | "project" },
): void {
	const pi = getPi() as ReturnType<typeof getPi> & { openPath?: (target: string) => Promise<unknown> };
	if (typeof pi.openPath === "function") {
		void pi.openPath(opts.resolvedPath ?? displayPath).catch(reportFailure);
		return;
	}
	if (opts.mcpScope && typeof pi.openMcpConfig === "function") {
		void pi
			.openMcpConfig(opts.mcpScope === "project" ? (opts.cwd ?? undefined) : undefined)
			.catch(reportFailure);
		return;
	}
	if (typeof pi.fileAction === "function") {
		void pi.fileAction("openDefault", opts.resolvedPath ?? displayPath, opts.cwd, null).catch(reportFailure);
	}
}

function StoragePathsNote({
	cwd,
	mcpConfigPath,
	skillPaths,
}: {
	cwd: string | null;
	mcpConfigPath?: string | null;
	skillPaths: readonly string[];
}) {
	const isZh = useI18nStore((s) => s.language === "zh");
	const home = inferHomeDir(mcpConfigPath, skillPaths);
	const piSkillsPath = home ? `${home}/.pi/agent/skills` : null;
	const agentSkillsPath = home ? `${home}/.agents/skills` : null;
	const projectSkillsPath = cwd ? `${cwd}/.agents/skills` : null;
	const userMcpPath = mcpConfigPath ?? (home ? `${home}/.pi/agent/mcp.json` : null);
	const projectMcpPath = cwd ? `${cwd}/.pi/mcp.json` : null;

	return (
		<div className="v2-cap-sources-note" data-testid="v2-skills-storage-paths">
			<span>{isZh ? "Skill 读取目录：" : "Skills loaded from: "}</span>
			<button
				type="button"
				className="v2-cap-path-link"
				onClick={() => openStoragePath("~/.pi/agent/skills", { resolvedPath: piSkillsPath, cwd })}
			>
				~/.pi/agent/skills
			</button>
			<span>{isZh ? "、" : ", "}</span>
			<button
				type="button"
				className="v2-cap-path-link"
				onClick={() => openStoragePath("~/.agents/skills", { resolvedPath: agentSkillsPath, cwd })}
			>
				~/.agents/skills
			</button>
			{cwd && (
				<>
					<span>{isZh ? "、当前课题 " : ", project "}</span>
					<button
						type="button"
						className="v2-cap-path-link"
						onClick={() => openStoragePath(".agents/skills", { resolvedPath: projectSkillsPath, cwd })}
					>
						.agents/skills
					</button>
				</>
			)}
			<span>{isZh ? " 及内置扩展包；MCP 读取配置：" : " & built-in packages; MCP config: "}</span>
			<button
				type="button"
				className="v2-cap-path-link"
				onClick={() =>
					openStoragePath("~/.pi/agent/mcp.json", {
						resolvedPath: userMcpPath,
						cwd,
						mcpScope: "user",
					})
				}
			>
				~/.pi/agent/mcp.json
			</button>
			{cwd && (
				<>
					<span>{isZh ? " 与课题级 " : " & project "}</span>
					<button
						type="button"
						className="v2-cap-path-link"
						onClick={() =>
							openStoragePath(".pi/mcp.json", {
								resolvedPath: projectMcpPath,
								cwd,
								mcpScope: "project",
							})
						}
					>
						.pi/mcp.json
					</button>
				</>
			)}
		</div>
	);
}

export function PageHead({
	cwd,
	mcpConfigPath,
	skillPaths = [],
	onUrl,
	onCreateWithAi,
	onPlugin,
}: {
	cwd: string | null;
	mcpConfigPath?: string | null;
	skillPaths?: readonly string[];
	onUrl: () => void;
	onCreateWithAi: () => void;
	onPlugin: () => void;
}) {
	const t = useT();
	return (
		<header className="v2-cap-head">
			<div className="min-w-0 flex-1">
				<h1 className="v2-cap-h1">{t("skillsConnections.v2.title")}</h1>
				<p className="v2-cap-sub">{t("skillsConnections.v2.subtitle")}</p>
				<StoragePathsNote cwd={cwd} mcpConfigPath={mcpConfigPath} skillPaths={skillPaths} />
			</div>
			<div className="v2-cap-head-actions">
				<V2Button size="sm" onClick={onUrl}>
					{t("skillsConnections.v2.addFromUrl")}
				</V2Button>
				<V2Button size="sm" onClick={onCreateWithAi}>
					{t("skillsConnections.v2.createWithAi")}
				</V2Button>
				<V2Button size="sm" variant="primary" onClick={onPlugin}>
					+ {t("skillsConnections.v2.addPlugin")}
				</V2Button>
			</div>
		</header>
	);
}
