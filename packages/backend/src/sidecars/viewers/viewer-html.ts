import type { PluginViewerKind } from "@gyoungwe/drone-contracts/nsh-protocol";

function escapeHtmlAttr(value: string): string {
	return value.replaceAll(/[&"'<>]/gu, (ch) => {
		if (ch === "&") return "&amp;";
		if (ch === '"') return "&quot;";
		if (ch === "'") return "&#39;";
		if (ch === "<") return "&lt;";
		return "&gt;";
	});
}

function safeScriptJson(value: unknown): string {
	return JSON.stringify(value)
		.replaceAll("<", "\\u003c")
		.replaceAll(">", "\\u003e")
		.replaceAll("&", "\\u0026")
		.replaceAll("\u2028", "\\u2028")
		.replaceAll("\u2029", "\\u2029");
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

const VIEWER_STYLES = `
:root{color-scheme:light}
*{box-sizing:border-box}
body{margin:0;background:var(--canvas-bg,#FAF8F3);color:var(--canvas-ink,#1F2421);font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;border-bottom:1px solid var(--canvas-border,#E4DFD5);background:var(--canvas-surface,#FFFFFF)}
h1{margin:0;font-size:15px;font-weight:600}
main{padding:16px}
.toolbar{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px;align-items:center}
input,select,button{font:inherit;border:1px solid var(--canvas-border,#E4DFD5);border-radius:var(--agys-radius-control,8px);padding:6px 10px;background:var(--canvas-surface,#FFFFFF);color:var(--canvas-ink,#1F2421)}
button.primary{background:var(--agys-primary,#2F6655);color:#fff;border-color:transparent;cursor:pointer}
.empty{padding:40px 20px;text-align:center;border:1px dashed var(--canvas-border,#E4DFD5);border-radius:var(--agys-radius-panel,14px);color:var(--canvas-muted,#5F6661)}
.card{border:1px solid var(--canvas-border,#E4DFD5);border-radius:var(--agys-radius-panel,14px);padding:12px 14px;background:var(--canvas-surface,#FFFFFF);margin-bottom:10px}
.badge{display:inline-block;padding:2px 8px;border-radius:6px;font-size:11px;font-weight:600;background:var(--agys-primary-soft,#E8F1EE);color:var(--agys-primary,#2F6655);font-variant-numeric:tabular-nums}
.table-wrap{overflow:auto;border:1px solid var(--canvas-border,#E4DFD5);border-radius:var(--agys-radius-panel,14px);background:var(--canvas-surface,#FFFFFF)}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
th,td{padding:7px 10px;border-bottom:1px solid var(--canvas-border,#E4DFD5);text-align:left;vertical-align:top}
th{font-weight:600;background:var(--canvas-bg,#FAF8F3)}
`;

function buildViewerClientScript(viewId: PluginViewerKind, instanceId: string, csrfToken?: string): string {
	const defaultEmpty = viewId === "dataset" ? "选择当前项目的数据整理记录" : "选择当前项目的核验记录";
	return `(function(){
  'use strict';
  var VIEW_ID=${safeScriptJson(viewId)};
  var INSTANCE_ID=${safeScriptJson(instanceId)};
  var DEFAULT_EMPTY=${safeScriptJson(defaultEmpty)};
  ${csrfToken ? `if(window.__droneSidecarBridge&&typeof window.__droneSidecarBridge.setCsrfToken==='function'){window.__droneSidecarBridge.setCsrfToken(${safeScriptJson(csrfToken)});}` : ""}
  var root=document.getElementById('app-root');
  var titleEl=document.getElementById('viewer-title');
  var metaEl=document.getElementById('viewer-meta');
  function el(tag,cls,txt){var n=document.createElement(tag);if(cls)n.className=cls;if(txt!==undefined)n.textContent=String(txt);return n;}
  function renderEmpty(st){
    root.innerHTML='';
    var box=el('div','empty',st.emptyPrompt||DEFAULT_EMPTY);
    root.appendChild(box);
  }
  function renderCitations(st){
    if(st.empty){renderEmpty(st);return;}
    titleEl.textContent=st.title||'Citations Viewer';
    metaEl.textContent='Rev '+st.revision+' · '+st.summary.supported+'/'+st.summary.total+' supported';
    root.innerHTML='';
    (st.claims||[]).forEach(function(c){
      var card=el('div','card');
      card.appendChild(el('span','badge',c.verdict+' · '+c.locator));
      card.appendChild(el('p','',c.claimText));
      if(c.evidenceQuote)card.appendChild(el('p','',c.evidenceQuote));
      var btn=el('button','primary','带回讨论');
      btn.addEventListener('click',function(){
        window.__droneSidecarBridge.sendReview({reviewSnippet:c.claimText,locator:c.locator,viewId:'citations',recordId:c.id,sourceId:c.citationKey});
      });
      card.appendChild(btn);
      root.appendChild(card);
    });
  }
  function renderDataset(st){
    if(st.empty){renderEmpty(st);return;}
    titleEl.textContent=st.title||'Curated Dataset Viewer';
    metaEl.textContent='Rev '+st.revision+' · '+st.progress.completed+'/'+st.progress.total;
    root.innerHTML='';
    var bar=el('div','toolbar');
    var exp=el('button','primary','导出安全 CSV');
    exp.addEventListener('click',function(){
      if(window.__droneSidecarBridge&&typeof window.__droneSidecarBridge.exportCsv==='function'){
        window.__droneSidecarBridge.exportCsv();
      }
    });
    bar.appendChild(exp);
    root.appendChild(bar);
    var wrap=el('div','table-wrap');
    var tbl=el('table');
    var thead=el('thead');
    var hr=el('tr');
    (st.columns||[]).forEach(function(col){hr.appendChild(el('th','',col));});
    thead.appendChild(hr);
    tbl.appendChild(thead);
    var tbody=el('tbody');
    (st.rows||[]).forEach(function(row){
      var tr=el('tr');
      (st.columns||[]).forEach(function(col){tr.appendChild(el('td','',row.values[col]??''));});
      tbody.appendChild(tr);
    });
    tbl.appendChild(tbody);
    wrap.appendChild(tbl);
    root.appendChild(wrap);
  }
  function refresh(){
    fetch('/api/state',{credentials:'same-origin',headers:{'X-Drone-Instance':INSTANCE_ID}})
      .then(function(r){return r.json();})
      .then(function(st){VIEW_ID==='citations'?renderCitations(st):renderDataset(st);})
      .catch(function(){});
  }
  refresh();
  if(typeof EventSource==='function'){
    var es=new EventSource('/api/events');
    es.onmessage=function(){refresh();};
  }
})();`;
}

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
	const heading = options.viewId === "citations" ? "Citations Viewer" : "Curated Dataset Viewer";
	const emptyText = options.viewId === "dataset" ? "选择当前项目的数据整理记录" : "选择当前项目的核验记录";
	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtmlAttr(heading)}</title>
<style nonce="${safeNonce}">${VIEWER_STYLES}</style>
<script src="/preload.js" nonce="${safeNonce}"></script>
</head>
<body>
<header>
  <h1 id="viewer-title">${escapeHtmlAttr(heading)}</h1>
  <span class="badge" id="viewer-meta">Offline · Same-Origin</span>
</header>
<main id="app-root">
  <div class="empty">${escapeHtmlAttr(emptyText)}</div>
</main>
<script nonce="${safeNonce}">${buildViewerClientScript(options.viewId, options.instanceId, options.csrfToken)}</script>
</body>
</html>`;
}
