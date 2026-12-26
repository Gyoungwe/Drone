import { buildMobileWebScript, type MobileWebBuildOptions } from "./mobile-web-script";
import { MOBILE_WEB_CSS } from "./mobile-web-styles";

export function buildMobileWebManifest(): string {
	return JSON.stringify({
		name: "Drone",
		short_name: "Drone",
		start_url: "/",
		display: "standalone",
		background_color: "#FAF8F3",
		theme_color: "#FAF8F3",
	});
}

export function renderMobileWebHtml(options: MobileWebBuildOptions = {}): string {
	const script = buildMobileWebScript(options);
	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#FAF8F3">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#141412">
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
      <input id="pair-code" class="input code-input" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" autocapitalize="none" autocorrect="off" spellcheck="false" enterkeyhint="go" placeholder="000000" required>
    </div>
    <div class="field">
      <label for="pair-device">设备名称（可选）</label>
      <input id="pair-device" class="input" type="text" maxlength="64" autocapitalize="words" autocorrect="off" enterkeyhint="done" placeholder="iPhone 16 Pro">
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
    <button id="btn-new-chat" class="icon-btn" type="button" aria-label="新建对话">＋</button>
  </header>

  <main class="main-area">
    <section id="view-chat" class="view-chat">
      <div id="chat-alerts" class="chat-alerts"></div>
      <div id="chat-feed" class="chat-feed"></div>
      <div class="composer">
        <div class="composer-meta">
          <select id="model-select" class="select" aria-label="选择模型"></select>
          <span id="readonly-hint" class="readonly-hint">只读模式</span>
        </div>
        <div class="composer-row">
          <textarea id="chat-input" aria-label="科研问题或指令" class="input composer-input" rows="1" enterkeyhint="send" placeholder="输入科研问题或指令…"></textarea>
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
    <button class="tab-btn" type="button" data-tab="projects">项目与文件</button>
    <button class="tab-btn" type="button" data-tab="knowledge">待审与知识</button>
    <button class="tab-btn" type="button" data-tab="literature">文献精简版</button>
  </nav>
</div>

<div id="session-sheet" class="sheet" role="dialog" aria-modal="true" aria-label="切换会话">
  <div class="sheet-panel">
    <div class="sheet-grabber" aria-hidden="true"><span class="sheet-grabber-bar"></span></div>
    <div class="sheet-head">
      <div class="sheet-title-wrap"><strong class="sheet-title">切换会话</strong></div>
      <button id="session-sheet-close" class="icon-btn bordered" type="button">关闭</button>
    </div>
    <div id="session-sheet-body" class="sheet-body"></div>
  </div>
</div>

<div id="file-sheet" class="sheet" role="dialog" aria-modal="true" aria-label="文件预览">
  <div class="sheet-panel">
    <div class="sheet-grabber" aria-hidden="true"><span class="sheet-grabber-bar"></span></div>
    <div class="sheet-head">
      <button id="file-sheet-close" class="icon-btn bordered" type="button">返回</button>
      <div class="sheet-title-wrap">
        <strong id="file-sheet-title" class="sheet-title">文件预览</strong>
        <span id="file-sheet-meta" class="sheet-sub"></span>
      </div>
      <a id="file-sheet-download" class="btn btn-sm btn-primary" hidden download>下载</a>
    </div>
    <div id="file-sheet-body" class="sheet-body"></div>
  </div>
</div>

<div id="toast" class="toast" role="status" aria-live="polite"></div>
<script>${script}</script>
</body>
</html>`;
}
