import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, open, realpath, stat } from "node:fs/promises";
import { basename } from "node:path";
import { promisify } from "node:util";
import { type NshHostContext, NshHostError } from "../types";
import { publicPath, workspacePath } from "./workspace";

// The UI byte picker does not expose a path. Local research tools need the
// original path, and we must re-check it when a queued message is dispatched.
export async function pick(folder: boolean, cwd: string, project = false) {
	if (process.platform === "win32") return (await windowsPicker(folder, false))[0] ?? null;
	const mac = process.platform === "darwin";
	const prompt = folder
		? project
			? 'choose folder with prompt "选择项目工作目录"'
			: 'choose folder with prompt "请选择此会话原来的工作区"'
		: 'choose file with prompt "选择研究附件"';
	const args = mac
		? [
				"-e",
				`on run argv\nactivate\nreturn POSIX path of (${prompt} default location (POSIX file (item 1 of argv) as alias))\nend run`,
				cwd,
			]
		: ["--file-selection", `--filename=${cwd}/`, ...(folder ? ["--directory"] : [])];
	try {
		const { stdout } = await promisify(execFile)(mac ? "/usr/bin/osascript" : "/usr/bin/zenity", args, {
			timeout: 120000,
		});
		return stdout.replace(/\r?\n$/, "");
	} catch (error) {
		const { code, stderr } = error as { code?: number; stderr?: string };
		if (mac ? stderr?.includes("(-128)") : code === 1) return null;
		throw new NshHostError("PICK_FAILED", "Picker unavailable");
	}
}

export async function windowsPicker(folder: boolean, literature: boolean): Promise<string[]> {
	if (process.platform !== "win32") throw new NshHostError("PICK_FAILED", "Picker unavailable");
	const dialog = folder
		? "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog"
		: "$dialog = New-Object System.Windows.Forms.OpenFileDialog";
	const options = literature && !folder ? "$dialog.Multiselect=$true; $dialog.Filter='PDF|*.pdf'" : "";
	const result = folder ? "$dialog.SelectedPath" : "$dialog.FileNames";
	const script = [
		"$ErrorActionPreference='Stop'",
		"[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
		"Add-Type -AssemblyName System.Windows.Forms",
		dialog,
		options,
		`if ($dialog.ShowDialog() -eq 'OK') { ConvertTo-Json -InputObject @(${result}) -Compress }`,
	].join("\n");
	const { stdout } = await promisify(execFile)(
		"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
		["-NoProfile", "-NonInteractive", "-STA", "-Command", script],
		{ timeout: 120000, windowsHide: true },
	);
	return stdout.trim() ? JSON.parse(stdout) : [];
}

export async function requireDirectory(ctx: NshHostContext, cwd: string) {
	try {
		const dir = await workspacePath(ctx, cwd);
		if (!(await stat(dir)).isDirectory()) throw Error();
		await access(dir, constants.R_OK | constants.X_OK);
		return dir;
	} catch {
		throw new NshHostError("WORKSPACE_UNAVAILABLE", "Workspace unavailable");
	}
}

export function conversationFiles(ctx: NshHostContext, choose = pick) {
	const selected = new Set<string>();
	async function readable(path: string) {
		try {
			const safe = await publicPath(ctx, await realpath(path));
			if (safe !== path || !(await stat(safe)).isFile() || /[\r\n]/.test(safe)) throw Error();
			const file = await open(safe, "r");
			await file.close();
		} catch {
			throw new NshHostError("ATTACHMENT_UNREADABLE", "Cannot read attachment");
		}
	}
	return {
		async authorize(cwd: string) {
			const folder = await choose(true, ctx.defaultCwd);
			if (!folder) return false;
			const root = await publicPath(ctx, await realpath(folder), true);
			if (root !== (await realpath(cwd).catch(() => "")))
				throw new NshHostError("WORKSPACE_MISMATCH", "Choose original folder");
			ctx.workspaceRoots.add(root);
			return true;
		},
		async pick() {
			const path = await choose(false, ctx.defaultCwd);
			if (!path) return null;
			const canonical = await realpath(path).catch(() => "");
			await readable(canonical);
			selected.add(canonical);
			return { path: canonical, name: basename(canonical), id: canonical, kind: "file" };
		},
		async validate(raw: unknown) {
			if (!Array.isArray(raw)) throw new NshHostError("INVALID_ARGS", "Expected attachments");
			for (const path of raw) {
				if (!selected.has(path)) throw new NshHostError("ATTACHMENT_UNREADABLE", "Select the file again");
				await readable(path);
			}
		},
	};
}
