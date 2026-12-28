import { hasControlChar } from "@gyoungwe/drone-contracts";

export type SidecarThemePreset = "warm-alabaster" | "soft-light-glass";

const ALLOWED_CSS_VAR_NAME = /^--(?:agys|canvas)-[a-z0-9-]+$/u;
const SAFE_CSS_VALUE = /^[#a-zA-Z0-9(),.%\s/_-]{1,120}$/u;
const FORBIDDEN_CSS_VALUE_PATTERN = /(?:url\s*\(|expression\s*\(|javascript:|data:|@import|<|>|;|\{|\})/iu;

export const MAX_REVIEW_SNIPPET_LENGTH = 4_000;
export const MAX_REVIEW_LOCATOR_LENGTH = 512;

export interface SidecarThemeTokens {
	readonly preset: SidecarThemePreset;
	readonly variables: Readonly<Record<string, string>>;
}

export interface StructuredReviewPayload {
	readonly reviewSnippet: string;
	readonly locator: string;
	readonly viewId?: string;
	readonly recordId?: string;
	readonly sourceId?: string;
	readonly requiresUserReview: true;
}

export const SIDECAR_THEME_PRESETS: Record<SidecarThemePreset, Readonly<Record<string, string>>> = {
	"warm-alabaster": {
		"--canvas-bg": "#FAF8F3",
		"--canvas-surface": "#FFFFFF",
		"--canvas-ink": "#1F2421",
		"--canvas-muted": "#5F6661",
		"--canvas-border": "#E4DFD5",
		"--agys-primary": "#2F6655",
		"--agys-primary-soft": "#E8F1EE",
		"--agys-accent": "#2F6655",
		"--agys-danger": "#B43C2E",
		"--agys-warning": "#9A6700",
		"--agys-radius-panel": "14px",
		"--agys-radius-control": "8px",
	},
	"soft-light-glass": {
		"--canvas-bg": "#F7F5F2",
		"--canvas-surface": "#FFFFFF",
		"--canvas-ink": "#1F2421",
		"--canvas-muted": "#5F6661",
		"--canvas-border": "#E2DDD6",
		"--agys-primary": "#A65438",
		"--agys-primary-soft": "#F6EAE5",
		"--agys-accent": "#A65438",
		"--agys-danger": "#B43C2E",
		"--agys-warning": "#9A6700",
		"--agys-radius-panel": "14px",
		"--agys-radius-control": "8px",
	},
};

export function resolveThemePreset(raw: unknown): SidecarThemePreset {
	return raw === "soft-light-glass" ? "soft-light-glass" : "warm-alabaster";
}

/** Filter CSS custom properties strictly to whitelisted `--agys-*` and `--canvas-*` names and safe values. */
export function sanitizeThemeVariables(
	raw: Readonly<Record<string, unknown>> | undefined,
): Record<string, string> {
	const out: Record<string, string> = {};
	if (!raw) return out;
	for (const [key, value] of Object.entries(raw)) {
		if (!ALLOWED_CSS_VAR_NAME.test(key)) continue;
		if (typeof value !== "string") continue;
		const trimmed = value.trim();
		if (!trimmed || !SAFE_CSS_VALUE.test(trimmed) || FORBIDDEN_CSS_VALUE_PATTERN.test(trimmed)) continue;
		out[key] = trimmed;
	}
	return out;
}

export function buildSidecarThemeTokens(
	presetRaw?: unknown,
	overrides?: Readonly<Record<string, unknown>>,
): SidecarThemeTokens {
	const preset = resolveThemePreset(presetRaw);
	const merged = {
		...SIDECAR_THEME_PRESETS[preset],
		...sanitizeThemeVariables(overrides),
	};
	return { preset, variables: merged };
}

function cleanSingleLine(raw: unknown, maxLen: number): string | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (!trimmed || trimmed.length > maxLen) return undefined;
	if (hasControlChar(trimmed, { includeLineSeparators: true })) return undefined;
	return trimmed;
}

/**
 * Validate `/_sidecar/send-message` payload.
 * Only structured review snippets + locators are accepted; never auto-sends user chat.
 */
export function validateReviewBridgePayload(raw: unknown): StructuredReviewPayload | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const rec = raw as Record<string, unknown>;
	if (typeof rec.reviewSnippet !== "string") return null;
	const snippet = rec.reviewSnippet.replaceAll("\r\n", "\n").trim();
	if (!snippet || snippet.length > MAX_REVIEW_SNIPPET_LENGTH) return null;
	if (hasControlChar(snippet, { includeLineSeparators: false })) return null;

	const locator = cleanSingleLine(rec.locator, MAX_REVIEW_LOCATOR_LENGTH);
	if (!locator) return null;

	const viewId = cleanSingleLine(rec.viewId, 64);
	const recordId = cleanSingleLine(rec.recordId, 128);
	const sourceId = cleanSingleLine(rec.sourceId, 128);
	return {
		reviewSnippet: snippet,
		locator,
		...(viewId ? { viewId } : {}),
		...(recordId ? { recordId } : {}),
		...(sourceId ? { sourceId } : {}),
		requiresUserReview: true,
	};
}

/** Render the same-origin `/preload.js` theme & host-bridge runtime (zero eval, zero external deps). */
export function renderPreloadScript(instanceId: string, initialTheme: SidecarThemeTokens): string {
	const safeInstanceId = JSON.stringify(instanceId);
	const safeThemeJson = JSON.stringify(initialTheme.variables);
	return [
		"(function(){",
		"'use strict';",
		`var INSTANCE_ID=${safeInstanceId};`,
		`var INITIAL_VARS=${safeThemeJson};`,
		"var ALLOWED_VAR=/^--(?:agys|canvas)-[a-z0-9-]+$/;",
		"var SAFE_VAL=/^[#a-zA-Z0-9(),.%\\s/_-]{1,120}$/;",
		"var BAD_VAL=/(?:url\\s*\\(|expression\\s*\\(|javascript:|data:|@import|<|>|;|\\{|\\})/i;",
		"var csrfToken='';",
		"function applyTheme(vars){",
		"  if(!vars||typeof vars!=='object')return;",
		"  var root=document.documentElement;",
		"  Object.keys(vars).forEach(function(k){",
		"    var v=vars[k];",
		"    if(ALLOWED_VAR.test(k)&&typeof v==='string'&&SAFE_VAL.test(v)&&!BAD_VAL.test(v)){",
		"      root.style.setProperty(k,v.trim());",
		"    }",
		"  });",
		"}",
		"applyTheme(INITIAL_VARS);",
		"function postToHost(payload){",
		"  if(window.nsh&&typeof window.nsh.postMessage==='function'){",
		"    window.nsh.postMessage(JSON.stringify(payload));",
		"  }",
		"}",
		"window.addEventListener('message',function(ev){",
		"  var msg=ev&&ev.data;",
		"  if(typeof msg==='string'){try{msg=JSON.parse(msg);}catch(_e){return;}}",
		"  if(!msg||typeof msg!=='object')return;",
		"  if(msg.type==='sidecar:theme'&&msg.variables){applyTheme(msg.variables);}",
		"  if(msg.type==='sidecar:bootstrap'){",
		"    if(msg.theme&&msg.theme.variables)applyTheme(msg.theme.variables);",
		"    if(typeof msg.csrfToken==='string')csrfToken=msg.csrfToken;",
		"    window.dispatchEvent(new CustomEvent('drone-sidecar-bootstrap',{detail:msg}));",
		"  }",
		"});",
		"window.__droneSidecarBridge={",
		"  instanceId:INSTANCE_ID,",
		"  applyTheme:applyTheme,",
		"  postToHost:postToHost,",
		"  getCsrfToken:function(){return csrfToken;},",
		"  setCsrfToken:function(t){if(typeof t==='string')csrfToken=t;},",
		"  sendReview:function(payload){",
		"    return fetch('/_sidecar/send-message',{",
		"      method:'POST',",
		"      credentials:'same-origin',",
		"      headers:{'Content-Type':'application/json','X-Drone-CSRF':csrfToken,'X-Drone-Instance':INSTANCE_ID},",
		"      body:JSON.stringify(payload)",
		"    }).then(function(r){return r.json();});",
		"  }",
		"};",
		"})();",
	].join("\n");
}
