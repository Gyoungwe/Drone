import { randomUUID } from "node:crypto";
import { copyFile, mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setReplyLanguage } from "@drone/backend";
import type { HostFileAction, SavedTabs, UiState } from "@drone/shared";
import { AppContract, isLocalResourceTarget } from "@drone/shared";
import { app, ClipboardItem, clipboard, dialog, nativeImage, nativeTheme, shell } from "electron";
import desktopPackage from "../../../package.json";
import { applyAttentionBadge } from "../attention-badge";
import { pickBackgroundImage } from "../background";
import { upgradeHomebrewShell } from "../core-update/homebrew-upgrade";
import type { CoreBootContext } from "../core-update/types";
import { ensureDailyDir } from "../daily";
import { electronDesktopHost } from "../desktop-host";
import { applyDesktopPrefs, currentDesktopPrefs } from "../desktop-prefs";
import { getFigureAnnotations, saveFigureAnnotations } from "../figure-annotations";
import { ensureExternalOpenSucceeded, runFileAction, toClipboardItemData } from "../file-actions";
import { previewLocalFile, resolveConfinedResourcePath, resolveResourcePath } from "../file-preview";
import { formalKnowledgeVault } from "../formal-knowledge";
import { bootstrapBioEnv, defaultHostEnvDeps, probeHostEnvironment } from "../host-env";
import { issueHtmlPreviewUrl } from "../html-preview-protocol";
import { isInsideRoot } from "../path-containment";
import { readKnowledgeVaultConfig, writeKnowledgeVaultConfig } from "../pi-onboarding-settings";
import {
	checkResearchSkillUpdates,
	getResearchSkillStatus,
	restartForResearchSkills,
	updateResearchSkills,
} from "../research-skill-updater";
import {
	addSkillRepository,
	checkSkillRepository,
	listSkillRepositories,
	removeSkillRepository,
	updateSkillRepository,
} from "../skill-repositories";
import { previewSkillUrl } from "../skill-repository-sources";
import { loadTabs, saveTabs } from "../tabs";
import { loadUiState, saveUiState } from "../ui-state";
import {
	checkForUpdates,
	downloadUpdate,
	installUpdate,
	markShellRestartPending,
	syncAutoRestartCoreUpdate,
} from "../updater";
import { getAppWindows } from "../window";
import { bindContract, type ContractImplementation } from "./bind-contract";
import { assertMainFrame } from "./caller-guard";
import { materializeSaveContent } from "./save-content";

const HOME_AGENT_CONFIG_FILES: Readonly<Record<string, "models.json" | "auth.json">> = {
	"~/.pi/agent/models.json": "models.json",
	"~/.pi/agent/auth.json": "auth.json",
};

function resolveHomeResourcePath(target: string, homeDir: string): string {
	if (target.includes("\0")) throw new Error("Invalid home resource path");
	let sub = target.slice(2);
	try {
		sub = decodeURIComponent(sub);
	} catch {
		// Keep literal sub-path when percent-sequence is not valid UTF-8.
	}
	if (sub.includes("\0")) throw new Error("Invalid home resource path");
	const home = resolve(homeDir);
	const candidate = resolve(home, sub);
	if (!isInsideRoot(home, candidate)) throw new Error("Home resource path escapes home directory");
	return candidate;
}

async function nearestExistingPath(target: string): Promise<string> {
	let current = resolve(target);
	while (true) {
		try {
			await stat(current);
			return current;
		} catch {
			const parent = dirname(current);
			if (parent === current) return current;
			current = parent;
		}
	}
}

async function ensureHomeAgentConfigFile(
	fileName: "models.json" | "auth.json",
	homeDir: string,
): Promise<string> {
	const configuredAgentDir = process.env.PI_CODING_AGENT_DIR?.trim();
	const agentDir = configuredAgentDir ? resolve(configuredAgentDir) : join(resolve(homeDir), ".pi", "agent");
	const guardRoot = configuredAgentDir ? agentDir : resolve(homeDir);
	const ancestor = await nearestExistingPath(agentDir);
	if (!configuredAgentDir) {
		const [realRoot, realAncestor] = await Promise.all([realpath(guardRoot), realpath(ancestor)]);
		if (!isInsideRoot(realRoot, realAncestor)) {
			throw new Error("Agent config directory escapes home directory via symlink");
		}
	}
	await mkdir(agentDir, { recursive: true, mode: 0o700 });
	const resolved = join(agentDir, fileName);
	await writeFile(resolved, "{}\n", { flag: "wx", mode: 0o600 }).catch((error: unknown) => {
		if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
	});
	return resolved;
}

/** 项目仓库地址（帮助跳转 + 关于页） */
const REPO_URL = "https://github.com/Gyoungwe/Drone";
const MAX_DROPPED_ATTACHMENT_BYTES = 100 * 1024 * 1024;

/** 写盘、联网更新、外部打开与文件对话框操作仅接受应用主窗口主框架调用。 */
const APP_MUTATIONS = new Set([
	"openExternal",
	"htmlPreviewUrl",
	"saveFigureAnnotations",
	"importDroppedFile",
	"resourceOpenExternal",
	"setAttentionBadge",
	"bootstrapBioEnv",
	"fileAction",
	"saveTabs",
	"saveUiState",
	"pickBackgroundImage",
	"checkForUpdates",
	"downloadUpdate",
	"installUpdate",
	"upgradeHomebrewShell",
	"checkResearchSkills",
	"updateResearchSkills",
	"restartForResearchSkills",
	"previewSkillUrl",
	"addSkillRepository",
	"checkSkillRepository",
	"updateSkillRepository",
	"removeSkillRepository",
	"saveFileDialog",
	"pickPath",
	"pickDirectory",
	"saveKnowledgeVaultConfig",
]);

/**
 * 应用域：窗口级功能（不依赖会话状态的部分也在此，诊断读取通过显式 service port）。
 * tabs/ui-state 持久化、背景图、更新、文件/目录对话框、git 分支、外链与应用信息。
 */
export function registerAppIpc(
	coreCtx?: Pick<CoreBootContext, "coreVersion" | "shellVersion" | "source" | "shellAbi">,
	onSkillsChanged?: () => Promise<void> | void,
): void {
	const implementation: ContractImplementation<typeof AppContract> = {
		getInfo: () => {
			const fallbackVersion = app.isPackaged ? app.getVersion() : desktopPackage.version;
			return {
				name: app.isPackaged ? app.getName() : "Drone",
				version: coreCtx?.coreVersion ?? fallbackVersion,
				...(coreCtx
					? {
							shellVersion: coreCtx.shellVersion,
							coreSource: coreCtx.source,
							shellAbi: coreCtx.shellAbi,
						}
					: {}),
				electron: process.versions.electron ?? "",
				chrome: process.versions.chrome ?? "",
				node: process.versions.node ?? "",
				platform: process.platform,
				arch: process.arch,
				repoUrl: REPO_URL,
			};
		},
		getDailyDir: () => ensureDailyDir(),
		openExternal: (url) => {
			if (typeof url === "string" && /^https?:\/\//.test(url)) return shell.openExternal(url);
		},
		filePreview: (...args) => previewLocalFile(args[0], args[1], args[2], args[3]),
		htmlPreviewUrl: (...args) => issueHtmlPreviewUrl(resolveResourcePath(args[0], args[1])),
		getFigureAnnotations: (...args) => getFigureAnnotations(resolveResourcePath(args[0], args[1])),
		saveFigureAnnotations: (target, cwd, annotations) =>
			saveFigureAnnotations(resolveResourcePath(target, cwd ?? undefined), annotations),
		importDroppedFile: async (sourcePath, sessionId) => {
			const source = await realpath(sourcePath);
			const info = await stat(source);
			if (!info.isFile()) throw new Error("Dropped path is not a file");
			if (info.size > MAX_DROPPED_ATTACHMENT_BYTES)
				throw new Error("Dropped file is larger than the 100 MB session attachment limit");
			const safeSession =
				String(sessionId)
					.replaceAll(/[^a-zA-Z0-9_-]/g, "_")
					.slice(0, 120) || "session";
			const directory = join(app.getPath("userData"), "session-attachments", safeSession);
			await mkdir(directory, { recursive: true });
			const target = join(directory, `${randomUUID()}-${basename(source)}`);
			await copyFile(source, target);
			return { path: target, name: basename(source), bytes: info.size };
		},
		resourceOpenExternal: async (...args) => {
			const [target, cwd, confineToCwd] = args;
			if (typeof target !== "string" || !target) return;
			if (!isLocalResourceTarget(target)) {
				if (!/^(?:https?|mailto|zotero|obsidian):/i.test(target))
					throw new Error("Unsupported external resource protocol");
				await shell.openExternal(target);
				return;
			}
			const homeDir = app.getPath("home");
			const agentConfigFile = !confineToCwd ? HOME_AGENT_CONFIG_FILES[target] : undefined;
			const isHomeAgentConfig = Boolean(agentConfigFile);
			const resolved = agentConfigFile
				? await ensureHomeAgentConfigFile(agentConfigFile, homeDir)
				: confineToCwd
					? await resolveConfinedResourcePath(target, cwd)
					: target.startsWith("~/")
						? resolveHomeResourcePath(target, homeDir)
						: resolveResourcePath(target, cwd);
			const error = await shell.openPath(resolved);
			if (error && isHomeAgentConfig) {
				const dirError = await shell.openPath(dirname(resolved));
				ensureExternalOpenSucceeded(dirError);
				return;
			}
			ensureExternalOpenSucceeded(error);
		},
		setAttentionBadge: async (count, overlay) => {
			applyAttentionBadge(
				{
					platform: process.platform,
					setBadgeCount: (n) => app.setBadgeCount(n),
					window: getAppWindows()[0] ?? null,
					imageFromDataUrl: (url) => nativeImage.createFromDataURL(url),
				},
				count,
				overlay,
			);
		},
		hostEnvironment: () => probeHostEnvironment(defaultHostEnvDeps(app.getPath("home"))),
		bootstrapBioEnv: (req) => bootstrapBioEnv(req, { homeDir: app.getPath("home") }),
		fileAction: (action, target, cwd, arg) =>
			runFileAction(
				{
					platform: process.platform,
					showItemInFolder: (path) => shell.showItemInFolder(path),
					openPath: (path) => shell.openPath(path),
					openExternal: (url) => shell.openExternal(url),
					trashItem: (path) => shell.trashItem(path),
					showSaveDialog: async (name) => {
						const defaultPath = join(currentDesktopPrefs().downloadDir ?? app.getPath("downloads"), name);
						const window = getAppWindows()[0];
						const result = window
							? await dialog.showSaveDialog(window, { defaultPath })
							: await dialog.showSaveDialog({ defaultPath });
						return result.canceled || !result.filePath ? null : result.filePath;
					},
					writeClipboard: async (formats) => {
						const data = toClipboardItemData(formats);
						if (Object.keys(data).length === 0) {
							clipboard.clear();
							return;
						}
						await clipboard.write([new ClipboardItem(data)]);
					},
				},
				action as HostFileAction,
				target,
				cwd,
				arg,
			),
		loadTabs: () => loadTabs(),
		saveTabs: (tabs) => saveTabs(tabs as SavedTabs),
		loadUiState: () => loadUiState(),
		saveUiState: (state) => {
			if (state.theme) nativeTheme.themeSource = state.theme;
			// UI language → reply-language rule for new/reloaded sessions and localized host strings.
			if (state.language) setReplyLanguage(state.language);
			if (state.desktop) {
				const applied = applyDesktopPrefs(state.desktop, electronDesktopHost, app.isPackaged);
				syncAutoRestartCoreUpdate(applied.autoRestartCoreUpdate);
			}
			return saveUiState(state as Partial<UiState>);
		},
		pickBackgroundImage: () => pickBackgroundImage(getAppWindows()[0]),
		checkForUpdates: () => checkForUpdates(),
		downloadUpdate: () => downloadUpdate(),
		installUpdate: () => installUpdate(),
		upgradeHomebrewShell: async () => {
			const result = await upgradeHomebrewShell();
			if (result.needsRestart) markShellRestartPending();
			return result;
		},
		getResearchSkillStatus: () => getResearchSkillStatus(),
		checkResearchSkills: (...args) => checkResearchSkillUpdates(args[0]),
		updateResearchSkills: (...args) => updateResearchSkills(args[0]),
		restartForResearchSkills: () => restartForResearchSkills(),
		listSkillRepositories: () => listSkillRepositories(),
		previewSkillUrl: (url) => previewSkillUrl(url),
		addSkillRepository: async (input) => {
			const result = await addSkillRepository(input);
			await onSkillsChanged?.();
			return result;
		},
		checkSkillRepository: (id) => checkSkillRepository(id),
		updateSkillRepository: async (id) => {
			const result = await updateSkillRepository(id);
			await onSkillsChanged?.();
			return result;
		},
		removeSkillRepository: async (id) => {
			await removeSkillRepository(id);
			await onSkillsChanged?.();
		},
		saveFileDialog: async (defaultName, content) => {
			const window = getAppWindows()[0];
			const options: Electron.SaveDialogOptions = {
				defaultPath: defaultName,
				filters: [{ name: "All Files", extensions: ["*"] }],
			};
			const result = window
				? await dialog.showSaveDialog(window, options)
				: await dialog.showSaveDialog(options);
			if (result.canceled || !result.filePath) return null;
			const materialized = await materializeSaveContent(content);
			if (typeof materialized === "string") await writeFile(result.filePath, materialized, "utf-8");
			else await writeFile(result.filePath, materialized);
			return result.filePath;
		},
		pickPath: async (...args) => {
			const [kind, defaultPath] = args;
			const window = getAppWindows()[0];
			const options: Electron.OpenDialogOptions = {
				properties: kind === "directory" ? ["openDirectory"] : ["openFile"],
				...(defaultPath ? { defaultPath } : {}),
			};
			const result = window
				? await dialog.showOpenDialog(window, options)
				: await dialog.showOpenDialog(options);
			return result.canceled ? null : (result.filePaths[0] ?? null);
		},
		pickDirectory: async () => {
			const window = getAppWindows()[0];
			const result = window
				? await dialog.showOpenDialog(window, { properties: ["openDirectory", "createDirectory"] })
				: await dialog.showOpenDialog({ properties: ["openDirectory", "createDirectory"] });
			return result.canceled ? null : (result.filePaths[0] ?? null);
		},
		formalKnowledgeVault: () =>
			formalKnowledgeVault({ isPackaged: app.isPackaged, userData: app.getPath("userData") }),
		getKnowledgeVaultConfig: () => readKnowledgeVaultConfig(),
		saveKnowledgeVaultConfig: (config) => writeKnowledgeVaultConfig(config),
	};
	bindContract(AppContract, implementation, {
		beforeInvoke: (event, _contract, method) => {
			if (APP_MUTATIONS.has(method)) assertMainFrame(event, "App", method);
		},
	});
}
