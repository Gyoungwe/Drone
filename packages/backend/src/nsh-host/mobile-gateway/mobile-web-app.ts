import { buildMobileWebScript } from "./mobile-web-script";

const MOBILE_WEB_CSS = `
:root {
  --bg: #F7F6F2;
  --surface: #FFFFFF;
  --surface-muted: #EFECE4;
  --line: #E4E0D6;
  --ink: #1C1B18;
  --ink-muted: #6E6A60;
  --accent: #2D5A3D;
  --accent-soft: #E9F1EC;
  --danger: #B54A35;
  --danger-soft: #FAECE9;
  --radius-lg: 14px;
  --radius-md: 10px;
  --radius-sm: 8px;
  --font-sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif;
  --font-mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
}
* { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
html, body {
  margin: 0; padding: 0; height: 100%; background: var(--bg); color: var(--ink);
  font-family: var(--font-sans); font-size: 15px; line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
[hidden] { display: none !important; }
.mono { font-family: var(--font-mono); font-size: 12.5px; }

/* Pair Screen */
.pair-screen {
  min-height: 100dvh; display: flex; align-items: center; justify-content: center;
  padding: calc(env(safe-area-inset-top) + 24px) 20px calc(env(safe-area-inset-bottom) + 24px);
}
.pair-card {
  width: 100%; max-width: 360px; background: var(--surface); border: 1px solid var(--line);
  border-radius: 18px; padding: 28px 22px; display: flex; flex-direction: column; gap: 16px;
}
.brand-kicker { font-size: 11px; letter-spacing: 0.14em; text-transform: uppercase; color: var(--ink-muted); }
.brand-title { margin: 0; font-size: 24px; font-weight: 600; letter-spacing: -0.02em; }
.brand-sub { margin: 0; font-size: 13.5px; color: var(--ink-muted); }
.field { display: flex; flex-direction: column; gap: 6px; }
.field label { font-size: 12.5px; color: var(--ink-muted); }
.input {
  width: 100%; min-height: 46px; padding: 10px 12px; border: 1px solid var(--line);
  border-radius: var(--radius-md); background: var(--bg); color: var(--ink);
  font-size: 16px; font-family: inherit; outline: none;
}
.input:focus { border-color: var(--accent); background: var(--surface); }
.code-input { text-align: center; font-size: 24px; letter-spacing: 0.32em; font-family: var(--font-mono); }
.error-text { min-height: 18px; font-size: 13px; color: var(--danger); }

/* App Shell */
.app-screen {
  height: 100dvh; display: flex; flex-direction: column; overflow: hidden;
}
.topbar {
  padding: calc(env(safe-area-inset-top) + 8px) 12px 10px;
  background: var(--surface); border-bottom: 1px solid var(--line);
  display: flex; align-items: center; gap: 8px; flex-shrink: 0;
}
.session-title {
  flex: 1; min-width: 0; font-weight: 600; font-size: 15.5px;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.icon-btn {
  min-width: 44px; min-height: 44px; padding: 0 10px; border: 1px solid var(--line);
  border-radius: var(--radius-sm); background: var(--bg); color: var(--ink);
  font-size: 13.5px; font-weight: 500; cursor: pointer; display: inline-flex;
  align-items: center; justify-content: center; flex-shrink: 0;
}
.icon-btn:disabled { opacity: 0.4; cursor: not-allowed; }
.mode-badge {
  font-size: 11.5px; padding: 3px 8px; border-radius: 999px; font-weight: 500; flex-shrink: 0;
}
.mode-badge.collab { background: var(--accent-soft); color: var(--accent); }
.mode-badge.readonly { background: var(--surface-muted); color: var(--ink-muted); }

/* Main Views */
.main-area { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.view-chat { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.view-scroll {
  flex: 1; min-height: 0; overflow-y: auto; -webkit-overflow-scrolling: touch;
  padding: 14px 14px 20px; display: flex; flex-direction: column; gap: 12px;
}
.chat-feed {
  flex: 1; min-height: 0; overflow-y: auto; -webkit-overflow-scrolling: touch;
  padding: 14px; display: flex; flex-direction: column; gap: 12px;
}
.msg {
  max-width: 92%; padding: 11px 14px; border-radius: var(--radius-lg);
  border: 1px solid var(--line); background: var(--surface); white-space: pre-wrap; word-break: break-word;
}
.msg.user { align-self: flex-end; background: var(--ink); color: #F7F6F2; border-color: var(--ink); }
.msg.assistant { align-self: flex-start; }
.trace {
  margin-bottom: 8px; padding: 6px 10px; border-radius: var(--radius-sm);
  background: var(--bg); border: 1px solid var(--line); font-size: 12.5px; color: var(--ink-muted);
}
.trace summary { cursor: pointer; font-weight: 500; }
.trace-item { margin-top: 4px; font-family: var(--font-mono); font-size: 11.5px; }

/* Alerts & Cards */
.chat-alerts { padding: 0 14px; display: flex; flex-direction: column; gap: 8px; flex-shrink: 0; }
.alert-card, .card {
  background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius-lg);
  padding: 14px; display: flex; flex-direction: column; gap: 8px; text-align: left; flex-shrink: 0;
}
.alert-card { border-color: var(--accent); background: #FCFBF8; }
.card-btn { width: 100%; cursor: pointer; font: inherit; color: inherit; }
.card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.card-title { font-weight: 600; font-size: 15px; }
.card-sub { font-size: 12.5px; color: var(--ink-muted); word-break: break-all; }
.card-body { font-size: 14px; color: var(--ink); white-space: pre-wrap; word-break: break-word; }
.empty-card {
  padding: 28px 16px; text-align: center; color: var(--ink-muted); font-size: 14px;
  border: 1px dashed var(--line); border-radius: var(--radius-lg); flex-shrink: 0;
}
.section-label { font-size: 12px; font-weight: 600; color: var(--ink-muted); margin-top: 4px; flex-shrink: 0; }
.note-body {
  margin: 0; padding: 10px; border-radius: var(--radius-sm); background: var(--bg);
  border: 1px solid var(--line); white-space: pre-wrap; word-break: break-word; font-size: 13px; flex-shrink: 0;
}
.pill {
  font-size: 11.5px; padding: 2px 8px; border-radius: 999px; background: var(--surface-muted); color: var(--ink-muted); flex-shrink: 0;
}

/* Buttons & Controls */
.btn-row { display: flex; flex-wrap: wrap; gap: 8px; flex-shrink: 0; }
.btn-stack { display: flex; flex-direction: column; gap: 8px; margin-top: 4px; flex-shrink: 0; }
.btn {
  min-height: 44px; padding: 0 14px; border: 1px solid var(--line); border-radius: var(--radius-sm);
  background: var(--surface); color: var(--ink); font-size: 14px; font-weight: 500; cursor: pointer; flex-shrink: 0;
}
.btn-primary { background: var(--ink); color: #F7F6F2; border-color: var(--ink); }
.btn-danger { background: var(--danger-soft); color: var(--danger); border-color: #E7C3BC; }
.btn-full { width: 100%; }
.ask-opt.selected { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); font-weight: 600; }
.btn:disabled { opacity: 0.42; cursor: not-allowed; }
.seg {
  display: flex; padding: 3px; border-radius: 999px; background: var(--surface-muted);
  border: 1px solid var(--line); gap: 4px; flex-shrink: 0;
}
.seg-btn {
  flex: 1; min-height: 38px; border: 0; border-radius: 999px; background: transparent;
  color: var(--ink-muted); font-size: 13.5px; font-weight: 500; cursor: pointer;
}
.seg-btn.active { background: var(--surface); color: var(--ink); box-shadow: 0 1px 2px rgba(0,0,0,0.06); }
.list {
  display: flex; flex-direction: column; flex-shrink: 0;
  background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius-lg); overflow: visible;
}
.list-row {
  min-height: 52px; padding: 12px 14px; font-size: 15px; width: 100%; flex-shrink: 0;
  border: 0; border-bottom: 1px solid var(--line);
  background: transparent; color: var(--ink); font-family: inherit; text-align: left;
  display: flex; align-items: center; justify-content: space-between; gap: 10px; cursor: pointer;
}
.list-row:first-child { border-top-left-radius: var(--radius-lg); border-top-right-radius: var(--radius-lg); }
.list-row:last-child { border-bottom: 0; border-bottom-left-radius: var(--radius-lg); border-bottom-right-radius: var(--radius-lg); }
.list-row:active { background: var(--surface-muted); }
.list-row.active { background: var(--accent-soft); font-weight: 600; }
.list-row-main { flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px; overflow: hidden; }
.list-row-icon { flex-shrink: 0; width: 18px; text-align: center; color: var(--ink-muted); font-size: 14px; }
.list-row-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.list-row-meta { flex-shrink: 0; display: inline-flex; align-items: center; gap: 6px; color: var(--ink-muted); font-size: 12.5px; }
.list-row-chevron { font-size: 18px; line-height: 1; color: var(--ink-muted); }
.list-toggle-btn {
  flex-shrink: 0; width: 100%; min-height: 44px; padding: 8px 14px;
  border: 1px dashed var(--line); border-radius: var(--radius-md);
  background: transparent; color: var(--ink-muted); font-size: 13px; cursor: pointer; text-align: center;
}
.ann-item { padding: 8px 0; border-top: 1px solid var(--line); }
.qa-turn { padding: 8px 10px; border-radius: var(--radius-sm); background: var(--bg); font-size: 13.5px; white-space: pre-wrap; }
.qa-turn.user { background: var(--surface-muted); }
.ask-row { display: flex; gap: 8px; }
.ask-row .input { flex: 1; }

/* Composer */
.composer {
  padding: 8px 12px 10px; background: var(--surface); border-top: 1px solid var(--line);
  display: flex; flex-direction: column; gap: 8px; flex-shrink: 0;
}
.composer-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.select {
  max-width: 68%; min-height: 36px; padding: 4px 10px; border: 1px solid var(--line);
  border-radius: var(--radius-sm); background: var(--bg); color: var(--ink); font-size: 13px;
}
.readonly-hint { font-size: 12px; color: var(--ink-muted); }
.composer-row { display: flex; gap: 8px; align-items: flex-end; }
.composer-input { flex: 1; min-height: 44px; max-height: 110px; resize: none; }

/* Bottom Nav */
.tabbar {
  display: grid; grid-template-columns: repeat(4, 1fr);
  background: var(--surface); border-top: 1px solid var(--line);
  padding: 4px 6px calc(env(safe-area-inset-bottom) + 4px); flex-shrink: 0;
}
.tab-btn {
  min-height: 48px; border: 0; background: transparent; color: var(--ink-muted);
  font-size: 13px; font-weight: 500; border-radius: var(--radius-sm); cursor: pointer;
}
.tab-btn.active { color: var(--ink); background: var(--surface-muted); font-weight: 600; }

/* Sheets */
.sheet {
  position: fixed; inset: 0; background: rgba(28, 27, 24, 0.35);
  display: none; align-items: flex-end; z-index: 30;
}
.sheet.open { display: flex; }
.sheet-panel {
  width: 100%; max-height: 84dvh; background: var(--bg); border-radius: 18px 18px 0 0;
  border-top: 1px solid var(--line); display: flex; flex-direction: column; overflow: hidden;
}
.sheet-head {
  padding: 12px 14px; background: var(--surface); border-bottom: 1px solid var(--line);
  border-radius: 18px 18px 0 0; display: flex; align-items: center; justify-content: space-between; flex-shrink: 0;
}
.sheet-body {
  flex: 1; min-height: 0; overflow-y: auto; -webkit-overflow-scrolling: touch;
  padding: 14px 14px calc(env(safe-area-inset-bottom) + 24px);
  display: flex; flex-direction: column; gap: 12px;
}
.crumb-row {
  display: flex; flex-wrap: nowrap; align-items: center; gap: 6px;
  overflow-x: auto; -webkit-overflow-scrolling: touch; flex-shrink: 0; padding-bottom: 2px;
}
.crumb-btn {
  min-height: 40px; padding: 6px 12px; border: 1px solid var(--line); border-radius: 8px;
  background: var(--surface); color: var(--ink); font-size: 14px; cursor: pointer;
  flex-shrink: 0; white-space: nowrap;
}
.crumb-sep { color: var(--ink-muted); font-size: 13px; flex-shrink: 0; }

/* Toast */
.toast {
  position: fixed; left: 50%; bottom: calc(env(safe-area-inset-bottom) + 74px);
  transform: translateX(-50%); background: var(--ink); color: #F7F6F2;
  padding: 9px 14px; border-radius: 999px; font-size: 13px; opacity: 0;
  pointer-events: none; transition: opacity 0.18s ease; z-index: 50; max-width: 90vw;
}
.toast.show { opacity: 1; }
`;

export function buildMobileWebManifest(): string {
	return JSON.stringify({
		name: "Drone",
		short_name: "Drone",
		start_url: "/",
		display: "standalone",
		background_color: "#F7F6F2",
		theme_color: "#F7F6F2",
	});
}

export function renderMobileWebHtml(): string {
	const script = buildMobileWebScript();
	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="theme-color" content="#F7F6F2">
<link rel="manifest" href="/manifest.json">
<title>Drone Mobile</title>
<style>${MOBILE_WEB_CSS}</style>
</head>
<body>
<main id="pair-screen" class="pair-screen">
  <form id="pair-form" class="pair-card">
    <div class="brand-kicker">DRONE WORKBENCH</div>
    <h1 class="brand-title">连接宿主机</h1>
    <p class="brand-sub">输入桌面端显示的 6 位配对码，通过内网安全接入科研工作台。</p>
    <div class="field">
      <label for="pair-code">6 位配对码</label>
      <input id="pair-code" class="input code-input" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" placeholder="000000" required>
    </div>
    <div class="field">
      <label for="pair-device">设备名称（可选）</label>
      <input id="pair-device" class="input" type="text" maxlength="64" placeholder="iPhone Safari">
    </div>
    <div id="pair-error" class="error-text" role="alert"></div>
    <button id="pair-submit" class="btn btn-primary btn-full" type="submit">连接工作台</button>
  </form>
</main>

<div id="app-screen" class="app-screen" hidden>
  <header class="topbar">
    <button id="btn-sessions" class="icon-btn" type="button">会话</button>
    <div id="session-title" class="session-title">对话</div>
    <span id="mode-badge" class="mode-badge readonly">只读</span>
    <button id="btn-files" class="icon-btn" type="button">文件</button>
    <button id="btn-new-chat" class="icon-btn" type="button" aria-label="新建对话">＋</button>
  </header>

  <main class="main-area">
    <section id="view-chat" class="view-chat">
      <div id="chat-feed" class="chat-feed"></div>
      <div id="chat-alerts" class="chat-alerts"></div>
      <div class="composer">
        <div class="composer-meta">
          <select id="model-select" class="select" aria-label="选择模型"></select>
          <span id="readonly-hint" class="readonly-hint">只读模式</span>
        </div>
        <div class="composer-row">
          <textarea id="chat-input" class="input composer-input" rows="1" placeholder="输入科研问题或指令…"></textarea>
          <button id="btn-abort" class="btn btn-danger" type="button" hidden>停止</button>
          <button id="btn-send" class="btn btn-primary" type="button">发送</button>
        </div>
      </div>
    </section>
    <section id="view-projects" class="view-scroll" hidden></section>
    <section id="view-knowledge" class="view-scroll" hidden></section>
    <section id="view-literature" class="view-scroll" hidden></section>
  </main>

  <nav class="tabbar" aria-label="主导航">
    <button class="tab-btn active" type="button" data-tab="chat">对话</button>
    <button class="tab-btn" type="button" data-tab="projects">项目</button>
    <button class="tab-btn" type="button" data-tab="knowledge">知识</button>
    <button class="tab-btn" type="button" data-tab="literature">文献</button>
  </nav>
</div>

<div id="session-sheet" class="sheet" role="dialog" aria-modal="true" aria-label="切换会话">
  <div class="sheet-panel">
    <div class="sheet-head">
      <strong>切换会话</strong>
      <button id="session-sheet-close" class="icon-btn" type="button">关闭</button>
    </div>
    <div id="session-sheet-body" class="sheet-body"></div>
  </div>
</div>

<div id="file-sheet" class="sheet" role="dialog" aria-modal="true" aria-label="宿主机文件">
  <div class="sheet-panel">
    <div class="sheet-head">
      <strong>宿主机文件</strong>
      <button id="file-sheet-close" class="icon-btn" type="button">关闭</button>
    </div>
    <div id="file-sheet-body" class="sheet-body"></div>
  </div>
</div>

<div id="toast" class="toast" role="status" aria-live="polite"></div>
<script>${script}</script>
</body>
</html>`;
}
