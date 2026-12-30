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
	return raw === "soft-light-glass" || raw === "glass" ? "soft-light-glass" : "warm-alabaster";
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

const PRELOAD_RUNTIME_LINES = [
	"var ALLOWED_VAR=/^--(?:agys|canvas)-[a-z0-9-]+$/;",
	"var SAFE_VAL=/^[#a-zA-Z0-9(),.%\\s/_-]{1,120}$/;",
	"var BAD_VAL=/(?:url\\s*\\(|expression\\s*\\(|javascript:|data:|@import|<|>|;|\\{|\\})/i;",
	"var csrfToken='';",
	"var THEME_ALIASES={canvas:'--canvas-bg',bg:'--canvas-bg',surface:'--canvas-surface',ink:'--canvas-ink',text:'--canvas-ink',muted:'--canvas-muted',border:'--canvas-border',primary:'--agys-primary',primarySoft:'--agys-primary-soft',accent:'--agys-accent',danger:'--agys-danger',warning:'--agys-warning',radiusPanel:'--agys-radius-panel',radiusControl:'--agys-radius-control'};",
	"function applyTheme(vars){",
	"  if(!vars||typeof vars!=='object')return;",
	"  var src=vars.variables&&typeof vars.variables==='object'?vars.variables:vars;",
	"  var root=document.documentElement;",
	"  Object.keys(src).forEach(function(k){",
	"    var cssKey=Object.prototype.hasOwnProperty.call(THEME_ALIASES,k)?THEME_ALIASES[k]:k;",
	"    var v=src[k];",
	"    if(ALLOWED_VAR.test(cssKey)&&typeof v==='string'&&SAFE_VAL.test(v)&&!BAD_VAL.test(v)){",
	"      root.style.setProperty(cssKey,v.trim());",
	"    }",
	"  });",
	"}",
	"applyTheme(INITIAL_VARS);",
	"function postToHost(payload){",
	"  if(window.nsh&&typeof window.nsh.postMessage==='function'){",
	"    try{",
	"      return window.nsh.postMessage(JSON.stringify(payload))!==false;",
	"    }catch(_e){",
	"      return false;",
	"    }",
	"  }",
	"  return false;",
	"}",
	"window.addEventListener('message',function(ev){",
	"  if(ev&&ev.origin&&ev.origin!=='null'&&ev.origin!==window.location.origin)return;",
	"  var msg=ev&&ev.data;",
	"  if(typeof msg==='string'){try{msg=JSON.parse(msg);}catch(_e){return;}}",
	"  if(!msg||typeof msg!=='object')return;",
	"  if(msg.type==='sidecar:theme'){",
	"    if(msg.variables)applyTheme(msg.variables);",
	"    else if(msg.theme)applyTheme(msg.theme);",
	"  }",
	"  if(msg.type==='sidecar:bootstrap'){",
	"    if(msg.theme)applyTheme(msg.theme);",
	"    if(typeof msg.csrfToken==='string')csrfToken=msg.csrfToken;",
	"    window.dispatchEvent(new CustomEvent('drone-sidecar-bootstrap',{detail:msg}));",
	"  }",
	"});",
	"function cleanLine(v,max){return typeof v==='string'?v.replace(/[\\x00-\\x1f\\x7f]/g,'').trim().slice(0,max):'';}",
	"window.__droneSidecarBridge={",
	"  instanceId:INSTANCE_ID,",
	"  applyTheme:applyTheme,",
	"  postToHost:postToHost,",
	"  getCsrfToken:function(){return csrfToken;},",
	"  setCsrfToken:function(t){if(typeof t==='string')csrfToken=t;},",
	"  exportCsv:function(){",
	"    postToHost({type:'sidecar:export_csv',instanceId:INSTANCE_ID});",
	"  },",
	"  sendReview:function(payload){",
	"    if(!payload||typeof payload!=='object'||Array.isArray(payload))return Promise.reject(new Error('Invalid review payload'));",
	"    var text=typeof payload.reviewSnippet==='string'?payload.reviewSnippet.replace(/\\r\\n/g,'\\n').replace(/[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f]/g,'').trim().slice(0,4000):'';",
	"    var locator=cleanLine(payload.locator,512);",
	"    if(!text||!locator)return Promise.reject(new Error('Invalid review payload'));",
	"    var clean={reviewSnippet:text,locator:locator};",
	"    var viewId=cleanLine(payload.viewId,64);if(viewId)clean.viewId=viewId;",
	"    var recordId=cleanLine(payload.recordId,128);if(recordId)clean.recordId=recordId;",
	"    var sourceId=cleanLine(payload.sourceId,128);if(sourceId)clean.sourceId=sourceId;",
	"    postToHost({",
	"      type:'sidecar:review_snippet',",
	"      text:text,",
	"      locator:locator,",
	"      viewId:viewId||undefined,",
	"      recordId:recordId||undefined,",
	"      sourceId:sourceId||undefined,",
	"      instanceId:INSTANCE_ID",
	"    });",
	"    return fetch('/_sidecar/send-message',{",
	"      method:'POST',",
	"      credentials:'same-origin',",
	"      headers:{'Content-Type':'application/json','X-Drone-CSRF':csrfToken,'X-Drone-Instance':INSTANCE_ID},",
	"      body:JSON.stringify(clean)",
	"    }).then(function(r){return r.json();});",
	"  }",
	"};",
] as const;

function safeJsLiteral(value: unknown): string {
	return JSON.stringify(value)
		.replaceAll("<", "\\u003c")
		.replaceAll(">", "\\u003e")
		.replaceAll("\u2028", "\\u2028")
		.replaceAll("\u2029", "\\u2029");
}

/** Render the same-origin `/preload.js` theme & host-bridge runtime (zero eval, zero external deps). */
export function renderPreloadScript(instanceId: string, initialTheme: SidecarThemeTokens): string {
	return [
		"(function(){",
		"'use strict';",
		`var INSTANCE_ID=${safeJsLiteral(instanceId)};`,
		`var INITIAL_VARS=${safeJsLiteral(initialTheme.variables)};`,
		...PRELOAD_RUNTIME_LINES,
		"})();",
	].join("\n");
}
