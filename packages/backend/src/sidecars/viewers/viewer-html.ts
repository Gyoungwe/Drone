import type { PluginViewerKind } from "@gyoungwe/drone-contracts/nsh-protocol";
import { buildCitationsClientScript, CITATIONS_VIEWER_STYLES, safeScriptJson } from "./viewer-citations-html";
import { buildDatasetClientScript, DATASET_VIEWER_STYLES } from "./viewer-dataset-html";

function escapeHtmlAttr(value: string): string {
	return value.replaceAll(/[&"'<>]/gu, (ch) => {
		if (ch === "&") return "&amp;";
		if (ch === '"') return "&quot;";
		if (ch === "'") return "&#39;";
		if (ch === "<") return "&lt;";
		return "&gt;";
	});
}

/**
 * Minimal same-origin `/bootstrap` page for Lane 0D handshake:
 * 1. Emits `window.nsh.postMessage({ type: "sidecar:ready", instanceId })`.
 * 2. Receives `{ type: "sidecar:bootstrap", ticket, csrfToken, theme }` from NSH host via `ref.postMessage`.
 * 3. Exchanges one-time ticket via `POST /api/session` (sets HttpOnly SameSite=Strict instance cookie) and loads `/`.
 */
export function renderBootstrapHtml(instanceId: string, nonce: string): string {
	const safeNonce = escapeHtmlAttr(nonce);
	const safeIdJson = safeScriptJson(instanceId);
	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Drone Sidecar Bootstrap</title>
<style nonce="${safeNonce}">
body{margin:0;background:var(--canvas-bg,#FAF8F3);color:var(--canvas-ink,#1F2421);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh}
.status{opacity:.75;font-size:13px}
</style>
<script src="/preload.js" nonce="${safeNonce}"></script>
</head>
<body>
<div class="status" id="boot-status">Initializing secure viewer…</div>
<script nonce="${safeNonce}">
(function(){
  'use strict';
  var instanceId=${safeIdJson};
  var statusEl=document.getElementById('boot-status');
  window.addEventListener('drone-sidecar-bootstrap',function(ev){
    var d=ev.detail||{};
    if(!d.ticket||!d.csrfToken)return;
    fetch('/api/session',{
      method:'POST',
      credentials:'same-origin',
      headers:{'Content-Type':'application/json','X-Drone-CSRF':d.csrfToken,'X-Drone-Instance':instanceId},
      body:JSON.stringify({ticket:d.ticket,csrfToken:d.csrfToken})
    }).then(function(r){
      if(!r.ok)throw new Error('HTTP '+r.status);
      window.location.replace('/');
    }).catch(function(err){
      if(statusEl)statusEl.textContent='Bootstrap failed: '+err.message;
    });
  });
  if(window.__droneSidecarBridge){
    window.__droneSidecarBridge.postToHost({type:'sidecar:ready',instanceId:instanceId});
  }
})();
</script>
</body>
</html>`;
}

const BASE_VIEWER_STYLES = `
:root{color-scheme:light}
*{box-sizing:border-box}
body{margin:0;background:var(--canvas-bg,#FAF8F3);color:var(--canvas-ink,#1F1E1A);font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 16px;border-bottom:1px solid var(--canvas-border,#DDD9CE);background:var(--canvas-surface,#FFFFFF)}
h1{margin:0;font-size:15px;font-weight:600;color:var(--canvas-ink,#1F1E1A)}
main{padding:12px 16px 16px}
.toolbar{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px;align-items:center}
input,select,button{font:inherit;border:1px solid var(--canvas-border,#DDD9CE);border-radius:var(--agys-radius-control,8px);padding:5px 10px;background:var(--canvas-surface,#FFFFFF);color:var(--canvas-ink,#1F1E1A);cursor:pointer}
input{cursor:text}
button:disabled{opacity:.45;cursor:not-allowed}
:focus-visible{outline:2px solid var(--agys-primary,#2F6655);outline-offset:1px}
button.primary{background:var(--agys-primary,#2F6655);color:#FAF8F3;border-color:transparent}
.empty{padding:40px 20px;text-align:center;border:1px dashed var(--canvas-border,#DDD9CE);border-radius:var(--agys-radius-panel,14px);color:var(--canvas-muted,#5A574E)}
.badge{display:inline-block;padding:2px 8px;border-radius:6px;font-size:11px;font-weight:600;background:var(--agys-primary-soft,#E2EDE8);color:var(--agys-primary,#2F6655);font-variant-numeric:tabular-nums}
.table-wrap{overflow:auto;max-inline-size:100%;border:none;border-top:1px solid var(--canvas-border,#DDD9CE);border-bottom:1px solid var(--canvas-border,#DDD9CE);border-radius:0;background:var(--canvas-surface,#FFFFFF)}
table{width:100%;border-collapse:separate;border-spacing:0;font-variant-numeric:tabular-nums}
th,td{padding:8px 12px;border-bottom:1px solid var(--canvas-border,#ECE9E0);text-align:left;vertical-align:top}
thead{position:sticky;top:0;z-index:1}
th{font-weight:600;font-size:12px;color:var(--canvas-muted,#5A574E);background:var(--canvas-bg,#FAF8F3);border-bottom-color:var(--canvas-border,#DDD9CE)}
tbody tr:last-child td{border-bottom:none}
`;

/**
 * Render the standalone offline Apache-2.0 viewer HTML (zero external CDNs,
 * zero `fonts.gstatic.com`, zero `pdfjs-dist@3.4.120`, fresh CSP nonce per response).
 */
export function renderViewerHtml(options: {
	readonly viewId: PluginViewerKind;
	readonly instanceId: string;
	readonly nonce: string;
	readonly csrfToken?: string;
}): string {
	const safeNonce = escapeHtmlAttr(options.nonce);
	const isCitations = options.viewId === "citations";
	const heading = isCitations ? "引文核验台" : "数据整理工作台";
	const emptyText = isCitations ? "选择当前项目的核验记录" : "选择当前项目的数据整理记录";
	const styles = BASE_VIEWER_STYLES + (isCitations ? CITATIONS_VIEWER_STYLES : DATASET_VIEWER_STYLES);
	const script = isCitations
		? buildCitationsClientScript(options.instanceId, options.csrfToken)
		: buildDatasetClientScript(options.instanceId, options.csrfToken);
	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtmlAttr(heading)}</title>
<style nonce="${safeNonce}">${styles}</style>
<script src="/preload.js" nonce="${safeNonce}"></script>
</head>
<body>
<header>
  <h1 id="viewer-title">${escapeHtmlAttr(heading)}</h1>
  <span class="badge" id="viewer-meta">离线 · 同源</span>
</header>
<main id="app-root">
  <div class="empty">${escapeHtmlAttr(emptyText)}</div>
</main>
<script nonce="${safeNonce}">${script}</script>
</body>
</html>`;
}
