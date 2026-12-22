import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { LoginEventPayload } from "@drone/shared";
import { type NshHostContext, NshHostError, type ProviderAuthInfo } from "../types";

// All dynamic data (including device codes and authorization URLs) travels by anonymous pipe.
const macDialog = `
ObjC.import("AppKit")
const app = Application.currentApplication()
app.includeStandardAdditions = true
const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
const input = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding)))
function run() {
 if(input.url && !$.NSWorkspace.sharedWorkspace.openURL($.NSURL.URLWithString(input.url))) throw Error("Browser unavailable")
 if(!input.message) return ""
 app.activate()
 if(input.notice){app.displayDialog(input.message,{buttons:["OK"]});return ""}
 if(input.options){
 const result=app.chooseFromList(input.options,{withPrompt:input.message})
 return result ? String(input.options.indexOf(result[0])) : ""
 }
 return app.displayDialog(input.message,{defaultAnswer:"",hiddenAnswer:!input.visible,withTitle:"Drone"}).textReturned
}`;

const winDialog = [
	"$ErrorActionPreference='Stop'",
	"$utf8=[System.Text.UTF8Encoding]::new($false)",
	"$sr=[System.IO.StreamReader]::new([Console]::OpenStandardInput(),$utf8); $raw=$sr.ReadToEnd(); $sr.Dispose()",
	"$payload=$raw | ConvertFrom-Json",
	"if ($payload.url) { Start-Process -FilePath ([string]$payload.url) }",
	"if (-not $payload.message) { exit 0 }",
	"Add-Type -AssemblyName System.Windows.Forms",
	"Add-Type -AssemblyName System.Drawing",
	"[System.Windows.Forms.Application]::EnableVisualStyles()",
	"if (-not ('DroneNativeAuthWin32' -as [type])) {",
	'  Add-Type -TypeDefinition \'using System; using System.Runtime.InteropServices; public static class DroneNativeAuthWin32 { [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd); }\'',
	"}",
	"$form=New-Object System.Windows.Forms.Form",
	"$form.Text='Drone'; $form.StartPosition='CenterScreen'; $form.FormBorderStyle='FixedDialog'",
	"$form.MaximizeBox=$false; $form.MinimizeBox=$false; $form.ShowInTaskbar=$true; $form.TopMost=$true",
	"$form.WindowState=[System.Windows.Forms.FormWindowState]::Normal",
	"$form.Font=New-Object System.Drawing.Font('Microsoft YaHei UI',9)",
	"$form.ClientSize=New-Object System.Drawing.Size(520,230)",
	"$label=New-Object System.Windows.Forms.Label; $label.Text=[string]$payload.message; $label.UseMnemonic=$false",
	"$label.Left=20; $label.Top=18; $label.AutoSize=$true; $label.MaximumSize=New-Object System.Drawing.Size(480,280)",
	"$form.Controls.Add($label)",
	"$labelBottom=$label.Top+$label.GetPreferredSize($label.MaximumSize).Height",
	"$ctrl=$null; $ctrlTop=[Math]::Max(76,$labelBottom+14)",
	"if ($payload.notice) {",
	"  $ok=New-Object System.Windows.Forms.Button; $ok.Text='OK'; $ok.Width=92; $ok.Height=30; $ok.Left=408; $ok.Top=[Math]::Max(140,$labelBottom+24); $ok.DialogResult=[System.Windows.Forms.DialogResult]::OK",
	"  $form.ClientSize=New-Object System.Drawing.Size(520,($ok.Bottom+20))",
	"  $form.AcceptButton=$ok; $form.CancelButton=$ok; $form.Controls.Add($ok)",
	"} else {",
	"  if ($payload.options) {",
	"    $ctrl=New-Object System.Windows.Forms.ListBox; $ctrl.Left=20; $ctrl.Top=$ctrlTop; $ctrl.Width=480; $ctrl.Height=84",
	"    foreach ($opt in $payload.options) { [void]$ctrl.Items.Add([string]$opt) }",
	"    if ($ctrl.Items.Count -gt 0) { $ctrl.SelectedIndex=0 }",
	"    $form.Controls.Add($ctrl); $btnTop=$ctrl.Bottom+16",
	"  } else {",
	"    $ctrl=New-Object System.Windows.Forms.TextBox; $ctrl.Left=20; $ctrl.Top=$ctrlTop; $ctrl.Width=480",
	"    $ctrl.UseSystemPasswordChar=(-not [bool]$payload.visible)",
	"    $form.Controls.Add($ctrl); $btnTop=$ctrl.Bottom+20",
	"  }",
	"  $ok=New-Object System.Windows.Forms.Button; $ok.Text='OK'; $ok.Width=92; $ok.Height=30; $ok.Left=308; $ok.Top=$btnTop; $ok.DialogResult=[System.Windows.Forms.DialogResult]::OK",
	"  $cancel=New-Object System.Windows.Forms.Button; $cancel.Text='Cancel'; $cancel.Width=92; $cancel.Height=30; $cancel.Left=408; $cancel.Top=$btnTop; $cancel.DialogResult=[System.Windows.Forms.DialogResult]::Cancel",
	"  $form.ClientSize=New-Object System.Drawing.Size(520,($ok.Bottom+20))",
	"  $form.AcceptButton=$ok; $form.CancelButton=$cancel; $form.Controls.AddRange(@($ok,$cancel))",
	"}",
	"$form.Add_Shown({",
	"  [void][DroneNativeAuthWin32]::ShowWindow($form.Handle,9)",
	"  [void][DroneNativeAuthWin32]::ShowWindow($form.Handle,5)",
	"  $form.Visible=$true; $form.Activate(); $form.BringToFront()",
	"  [void][DroneNativeAuthWin32]::SetForegroundWindow($form.Handle)",
	"  if ($ctrl) { [void]$ctrl.Focus() } else { [void]$ok.Focus() }",
	"})",
	"$dialogResult=$form.ShowDialog()",
	"if ($payload.notice) { exit 0 }",
	"if ($dialogResult -ne [System.Windows.Forms.DialogResult]::OK) { exit 1 }",
	"$sw=[System.IO.StreamWriter]::new([Console]::OpenStandardOutput(),$utf8)",
	"if ($payload.options) { if ($ctrl.SelectedIndex -ge 0) { $sw.Write([string]$ctrl.SelectedIndex) } } else { $sw.Write($ctrl.Text) }",
	"$sw.Flush(); $sw.Dispose()",
].join("\n");

export type NativePromptInput = {
	visible?: boolean;
	message?: string;
	url?: string;
	options?: string[];
	notice?: boolean;
};

const MAX_AUTH_URL_LEN = 16_384;

function hasControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) return true;
	}
	return false;
}

export function validateAuthorizationUrl(rawUrl: string): string {
	if (!rawUrl || rawUrl.length > MAX_AUTH_URL_LEN || hasControlChar(rawUrl)) {
		throw new NshHostError("INVALID_ARGS", "Invalid authorization URL");
	}
	let url: URL;
	try {
		url = new URL(rawUrl);
	} catch {
		throw new NshHostError("INVALID_ARGS", "Invalid authorization URL");
	}
	if (url.username || url.password) {
		throw new NshHostError("INVALID_ARGS", "Invalid authorization URL");
	}
	const local = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
	if (!local && url.protocol !== "https:") {
		throw new NshHostError("INVALID_ARGS", "Invalid authorization URL");
	}
	return url.toString();
}

export function buildNativePromptCommand(platform: NodeJS.Platform = process.platform): {
	file: string;
	args: string[];
	windowsHide?: boolean;
} {
	if (platform === "win32") {
		return {
			file: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
			args: ["-NoProfile", "-NonInteractive", "-STA", "-Command", winDialog],
			windowsHide: true,
		};
	}
	return {
		file: "/usr/bin/osascript",
		args: ["-l", "JavaScript", "-e", macDialog],
	};
}

export function nativePrompt(
	input: NativePromptInput,
	signal?: AbortSignal,
	platform: NodeJS.Platform = process.platform,
	execFn: typeof execFile = execFile,
): Promise<string> {
	return new Promise((resolve, reject) => {
		const payload: NativePromptInput = input.url
			? { ...input, url: validateAuthorizationUrl(input.url) }
			: input;
		const cmd = buildNativePromptCommand(platform);
		const fail = () => reject(new NshHostError("CANCELLED", "Native authorization cancelled"));
		const child = execFn(
			cmd.file,
			cmd.args,
			{ signal, timeout: 180000, ...(cmd.windowsHide ? { windowsHide: true } : {}) },
			(err, out) => (err ? fail() : resolve(String(out).trim())),
		);
		child.stdin?.on("error", fail).end(JSON.stringify(payload));
	});
}

export async function authorize(
	backend: NshHostContext["backend"],
	p: ProviderAuthInfo,
	promptUser = nativePrompt,
) {
	const { settings, login, sessions } = backend;
	if (p.authKind === "api-key" && settings) {
		const key = await promptUser({ message: `${p.label} · API Key`, visible: false });
		if (!key) throw Error("Empty API key");
		await settings.saveApiKey(p.provider, key);
		return;
	}
	if (!login || !sessions) throw Error("Login unavailable");
	const id = randomUUID();
	const prompts = new Map<string, AbortController>();
	const abort = new AbortController();
	async function handle(payload: LoginEventPayload) {
		if (payload.loginId !== id) return;
		if (payload.kind === "event") {
			const e = payload.event;
			if (e.type === "auth_url" && !e.instructions?.includes("未自动打开")) {
				await promptUser({ url: e.url }, abort.signal);
			}
			if (e.type === "device_code")
				await promptUser(
					{ url: e.verificationUri, message: `${p.label} · ${e.userCode}`, notice: true },
					abort.signal,
				);
		} else if (payload.kind === "prompt-cancel") {
			prompts.get(payload.promptId)?.abort();
		} else {
			const { prompt, promptId } = payload;
			const ctrl = new AbortController();
			prompts.set(promptId, ctrl);
			const options = prompt.type === "select" ? prompt.options : undefined;
			const visible = prompt.type !== "secret" && String(prompt.type) !== "password";
			const result = await promptUser(
				{ message: `${p.label} · ${prompt.message}`, options: options?.map((o) => o.label), visible },
				ctrl.signal,
			).catch((error) => {
				if (!ctrl.signal.aborted) throw error;
			});
			if (result === undefined) return;
			if (!result) login?.cancel(id);
			else login?.respond(id, promptId, options?.[Number(result)]?.id ?? result);
		}
	}
	const off = sessions.onLoginEvent((payload) => {
		void handle(payload).catch(() => login.cancel(id));
	});
	try {
		if (!(await login.startLogin(id, p.provider)).ok)
			throw new NshHostError("AUTH_FAILED", "Authorization incomplete");
	} finally {
		off();
		abort.abort();
		for (const ctrl of prompts.values()) ctrl.abort();
	}
}
