import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { LoginEventPayload } from "@drone/shared";
import { type NshHostContext, NshHostError, type ProviderAuthInfo } from "../types";

// All dynamic data (including device codes and authorization URLs) travels by anonymous pipe.
const dialog = `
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

type Input = { visible?: boolean; message?: string; url?: string; options?: string[]; notice?: boolean };
export function nativePrompt(input: Input, signal?: AbortSignal): Promise<string> {
	return new Promise((resolve, reject) => {
		if (input.url) {
			const url = new URL(input.url);
			const local = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
			if (!local && url.protocol !== "https:") throw Error("Invalid authorization URL");
		}
		const fail = () => reject(new NshHostError("CANCELLED", "Native authorization cancelled"));
		const child = execFile(
			"/usr/bin/osascript",
			["-l", "JavaScript", "-e", dialog],
			{ signal, timeout: 180000 },
			(err, out) => (err ? fail() : resolve(out.trim())),
		);
		child.stdin?.on("error", fail).end(JSON.stringify(input));
	});
}

export async function authorize(
	backend: NshHostContext["backend"],
	p: ProviderAuthInfo,
	promptUser = nativePrompt,
) {
	const { settings, login, sessions } = backend;
	if (p.authKind === "api-key" && settings) {
		const key = await promptUser({ message: `${p.label} · API Key` });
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
			if (e.type === "auth_url") await promptUser({ url: e.url }, abort.signal);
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
			const result = await promptUser(
				{ message: `${p.label} · ${prompt.message}`, options: options?.map((o) => o.label) },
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
