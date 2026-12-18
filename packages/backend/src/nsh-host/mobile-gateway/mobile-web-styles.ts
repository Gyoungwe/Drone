export const MOBILE_WEB_CSS = `
:root {
  --bg: #F7F6F2;
  --surface: #FFFFFF;
  --surface-muted: #EFECE4;
  --line: rgba(28, 27, 24, 0.09);
  --line-strong: rgba(28, 27, 24, 0.16);
  --shadow-card: 0 1px 2px rgba(28, 27, 24, 0.04), 0 0 0 1px rgba(28, 27, 24, 0.02);
  --ink: #1C1B18;
  --ink-muted: #6E6A60;
  --accent: #2D5A3D;
  --accent-soft: #E9F1EC;
  --danger: #B54A35;
  --danger-soft: #FAECE9;
  --radius-lg: 14px;
  --radius-md: 11px;
  --radius-sm: 9px;
  --font-sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif;
  --font-mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  --ease-out: cubic-bezier(0.23, 1, 0.32, 1);
  --ease-in-out: cubic-bezier(0.77, 0, 0.175, 1);
  --ease-drawer: cubic-bezier(0.32, 0.72, 0, 1);
}
* { box-sizing: border-box; }
html {
  -webkit-tap-highlight-color: transparent;
  -webkit-text-size-adjust: 100%;
  text-size-adjust: 100%;
  overscroll-behavior: none;
}
html, body {
  margin: 0; padding: 0; height: 100%; background: var(--bg); color: var(--ink);
  font-family: var(--font-sans); font-size: 15px; line-height: 1.5;
  -webkit-font-smoothing: antialiased; overscroll-behavior: none;
}
button, a, select, summary, [role="button"] {
  touch-action: manipulation;
}
button, [role="button"], .btn, .icon-btn, .tab-btn, .proj-pill, .file-chip, .crumb-btn, .trace summary, .mode-badge, .pill {
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
}
[hidden] { display: none !important; }
.mono { font-family: var(--font-mono); font-size: 12px; font-variant-numeric: tabular-nums; }

/* Pair Screen */
.pair-screen {
  min-height: 100svh; display: flex; align-items: center; justify-content: center;
  padding:
    calc(env(safe-area-inset-top, 0px) + 24px)
    calc(env(safe-area-inset-right, 0px) + 20px)
    calc(env(safe-area-inset-bottom, 0px) + 24px)
    calc(env(safe-area-inset-left, 0px) + 20px);
}
.pair-card {
  width: 100%; max-width: 360px; background: var(--surface); border: 1px solid var(--line);
  box-shadow: 0 10px 30px rgba(28, 27, 24, 0.06), 0 1px 2px rgba(28, 27, 24, 0.04);
  border-radius: 18px; padding: 26px 20px; display: flex; flex-direction: column; gap: 15px;
}
.brand-kicker { font-size: 11px; letter-spacing: 0.14em; text-transform: uppercase; color: var(--ink-muted); }
.brand-title { margin: 0; font-size: 22px; font-weight: 600; letter-spacing: -0.02em; }
.brand-sub { margin: 0; font-size: 13.5px; color: var(--ink-muted); }
.field { display: flex; flex-direction: column; gap: 6px; }
.field label { font-size: 12.5px; color: var(--ink-muted); }
.input {
  width: 100%; min-height: 44px; padding: 9px 12px; border: 1px solid var(--line);
  border-radius: var(--radius-md); background: var(--bg); color: var(--ink);
  font-size: 16px; font-family: inherit; outline: none;
}
.input:focus { border-color: var(--accent); background: var(--surface); }
.code-input { text-align: center; font-size: 24px; letter-spacing: 0.32em; font-family: var(--font-mono); }
.error-text { min-height: 40px; line-height: 20px; font-size: 13px; color: var(--danger); }

/* App Shell — iPhone 16 Pro (402x874) */
.app-screen {
  height: 100dvh; display: flex; flex-direction: column; overflow: hidden;
}
.topbar {
  min-height: calc(env(safe-area-inset-top, 0px) + 48px);
  padding:
    calc(env(safe-area-inset-top, 0px) + 4px)
    calc(env(safe-area-inset-right, 0px) + 12px)
    6px
    calc(env(safe-area-inset-left, 0px) + 12px);
  background: rgba(255, 255, 255, 0.94); border-bottom: 1px solid var(--line);
  display: flex; align-items: center; gap: 8px; flex-shrink: 0;
  backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
}
.session-title {
  flex: 1; min-width: 0; font-weight: 600; font-size: 15.5px; letter-spacing: -0.01em;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; text-align: center; line-height: 1.4;
}
.icon-btn {
  min-width: 44px; min-height: 44px; padding: 0 11px; border: 1px solid transparent;
  border-radius: var(--radius-md); background: transparent; color: var(--ink);
  font-size: 14px; font-weight: 500; cursor: pointer; display: inline-flex;
  align-items: center; justify-content: center; flex-shrink: 0;
  transition: transform 150ms var(--ease-out), background-color 150ms ease, opacity 150ms ease;
}
.icon-btn:active:not(:disabled) { background: var(--surface-muted); transform: scale(0.96); transition-duration: 100ms; }
.icon-btn.bordered { border-color: var(--line); background: var(--bg); }
.icon-btn:disabled { opacity: 0.38; cursor: not-allowed; }
.mode-badge {
  font-size: 11px; padding: 3px 8px; min-width: 42px; text-align: center; border-radius: 999px; font-weight: 600; flex-shrink: 0;
  letter-spacing: 0.02em; font-variant-numeric: tabular-nums;
}
.mode-badge.collab { background: var(--accent-soft); color: var(--accent); }
.mode-badge.readonly { background: var(--surface-muted); color: var(--ink-muted); }

/* Main Views */
.main-area { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.view-chat { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; }
.view-scroll {
  flex: 1; min-height: 0; overflow-y: auto; -webkit-overflow-scrolling: touch; scrollbar-gutter: stable;
  overscroll-behavior: contain;
  padding: 12px calc(env(safe-area-inset-right, 0px) + 14px) 20px calc(env(safe-area-inset-left, 0px) + 14px);
  display: flex; flex-direction: column; gap: 10px; overflow-anchor: auto;
}
.chat-feed {
  flex: 1; min-height: 0; overflow-y: auto; -webkit-overflow-scrolling: touch; scrollbar-gutter: stable;
  overscroll-behavior: contain;
  padding: 12px calc(env(safe-area-inset-right, 0px) + 14px) 16px calc(env(safe-area-inset-left, 0px) + 14px);
  display: flex; flex-direction: column; gap: 10px; overflow-anchor: auto;
}
.msg {
  max-width: 90%; min-width: 0; padding: 10px 13px; border-radius: 16px;
  border: 1px solid var(--line); background: var(--surface);
  white-space: pre-wrap; overflow-wrap: anywhere; font-size: 14.5px; line-height: 1.55;
}
.msg-body { min-width: 0; overflow-wrap: anywhere; }
.msg.user {
  align-self: flex-end; background: var(--ink); color: #F7F6F2; border-color: var(--ink);
  border-bottom-right-radius: 5px;
}
.msg.assistant { align-self: flex-start; border-bottom-left-radius: 5px; }
.trace {
  margin-bottom: 6px; padding: 5px 9px; border-radius: var(--radius-sm);
  background: var(--bg); border: 1px solid var(--line); font-size: 12px; color: var(--ink-muted);
}
.trace summary { cursor: pointer; font-weight: 500; }
.trace-item { margin-top: 3px; font-family: var(--font-mono); font-size: 11px; overflow-wrap: anywhere; }

/* File Path Chips in Chat */
.file-chips {
  display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; padding-top: 8px;
  border-top: 1px solid var(--line);
}
.msg.user .file-chips { border-top-color: rgba(255, 255, 255, 0.16); }
.file-chip {
  min-height: 36px; max-width: 100%; padding: 5px 10px; border-radius: 999px;
  border: 1px solid var(--line); background: var(--bg); color: var(--accent);
  font-size: 12.5px; font-weight: 500; cursor: pointer; display: inline-flex;
  align-items: center; gap: 5px; font-family: var(--font-mono);
  transition: transform 150ms var(--ease-out), background-color 150ms ease;
}
.file-chip:active { background: var(--accent-soft); transform: scale(0.97); transition-duration: 100ms; }
.file-chip-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 240px; }

/* Alerts & Slim Cards */
.chat-alerts {
  position: absolute; top: 0; left: 0; right: 0; z-index: 12; max-height: 58%; overflow-y: auto;
  padding: 8px 14px; display: flex; flex-direction: column; gap: 8px; pointer-events: none;
}
.chat-alerts:empty { display: none; padding: 0; }
.chat-alerts > * { pointer-events: auto; box-shadow: 0 8px 24px rgba(28, 27, 24, 0.08); }
.alert-card, .card {
  background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius-lg);
  box-shadow: var(--shadow-card);
  padding: 12px 14px; display: flex; flex-direction: column; gap: 7px; text-align: left; flex-shrink: 0;
}
.alert-card { border-color: var(--accent); background: #FAFDFB; }
.card-btn { width: 100%; cursor: pointer; font: inherit; color: inherit; transition: transform 150ms var(--ease-out), background-color 150ms ease; }
.card-btn:active { background: var(--bg); transform: scale(0.985); transition-duration: 100ms; }
.card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; min-width: 0; }
.card-head > .card-title { flex: 1; min-width: 0; }
.card-title { font-weight: 600; font-size: 14.5px; line-height: 1.42; overflow-wrap: anywhere; min-width: 0; }
.card-sub { font-size: 12px; line-height: 1.45; color: var(--ink-muted); overflow-wrap: anywhere; min-width: 0; }
.card-body { font-size: 13.5px; line-height: 1.48; color: var(--ink); white-space: pre-wrap; overflow-wrap: anywhere; min-width: 0; }
.clamp-2 {
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; line-height: 1.45;
}
.empty-card {
  padding: 24px 16px; text-align: center; color: var(--ink-muted); font-size: 13.5px;
  border: 1px dashed var(--line); border-radius: var(--radius-lg); flex-shrink: 0;
}
.section-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  margin-top: 2px; flex-shrink: 0;
}
.section-label { font-size: 12px; font-weight: 600; color: var(--ink-muted); letter-spacing: 0.02em; flex-shrink: 0; }
.note-body {
  margin: 0; padding: 10px 12px; border-radius: var(--radius-sm); background: var(--bg);
  border: 1px solid var(--line); white-space: pre-wrap; overflow-wrap: anywhere; font-size: 13px; flex-shrink: 0;
}
.pill {
  font-size: 11px; padding: 2px 7px; min-width: 24px; text-align: center; border-radius: 999px; background: var(--surface-muted);
  color: var(--ink-muted); font-weight: 500; flex-shrink: 0; white-space: nowrap; font-variant-numeric: tabular-nums;
}
.pill.accent { background: var(--accent-soft); color: var(--accent); }

/* Horizontal Project Strip */
.proj-strip {
  display: flex; gap: 8px; overflow-x: auto; -webkit-overflow-scrolling: touch;
  touch-action: pan-x; overscroll-behavior-x: contain;
  padding-bottom: 2px; flex-shrink: 0; scrollbar-width: none;
}
.proj-strip::-webkit-scrollbar { display: none; }
.proj-pill {
  min-height: 44px; max-width: 260px; padding: 0 13px; border-radius: 999px; border: 1px solid var(--line);
  background: var(--surface); color: var(--ink); font-size: 13.5px; font-weight: 500;
  cursor: pointer; flex-shrink: 0; display: inline-block; line-height: 42px;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  transition: transform 150ms var(--ease-out), background-color 150ms ease, color 150ms ease;
}
.proj-pill.active { background: var(--ink); color: #F7F6F2; border-color: var(--ink); }

/* Buttons & Controls */
.btn-row { display: flex; flex-wrap: wrap; gap: 8px; flex-shrink: 0; }
.btn-stack { display: flex; flex-direction: column; gap: 7px; margin-top: 2px; flex-shrink: 0; }
.btn {
  min-height: 44px; padding: 0 13px; border: 1px solid var(--line); border-radius: var(--radius-md);
  background: var(--surface); color: var(--ink); font-size: 13.5px; font-weight: 500;
  cursor: pointer; flex-shrink: 0; display: inline-flex; align-items: center; justify-content: center;
  text-decoration: none;
  transition: transform 150ms var(--ease-out), background-color 150ms ease, border-color 150ms ease, opacity 150ms ease;
}
.btn-sm { min-height: 36px; padding: 0 11px; font-size: 12.5px; }
.btn-primary { background: var(--ink); color: #F7F6F2; border-color: var(--ink); }
.btn-danger { background: var(--danger-soft); color: var(--danger); border-color: #E7C3BC; }
.btn-full { width: 100%; }
.ask-opt {
  height: auto; min-height: 44px; padding: 10px 13px; text-align: left; justify-content: flex-start;
  white-space: normal; overflow-wrap: anywhere; line-height: 1.38;
}
.ask-opt.selected { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); font-weight: 500; }
.ask-submit { font-variant-numeric: tabular-nums; }
.crumb-btn, .list-toggle-btn, .list-row {
  transition: transform 150ms var(--ease-out), background-color 150ms ease;
}
.btn:active:not(:disabled), .proj-pill:active:not(:disabled), .crumb-btn:active:not(:disabled), .list-toggle-btn:active:not(:disabled), .tab-btn:active:not(:disabled) {
  transform: scale(0.97);
  transition-duration: 100ms;
}
.btn:active:not(:disabled):not(.btn-primary):not(.btn-danger) { background: var(--surface-muted); }
.btn-primary:active:not(:disabled) { opacity: 0.9; }
.btn-danger:active:not(:disabled) { background: #F5DFDA; }
.proj-pill:active:not(.active) { background: var(--surface-muted); }
.crumb-btn:active, .list-toggle-btn:active { background: var(--surface-muted); }
.tab-btn:active:not(.active) { background: rgba(239, 236, 228, 0.65); }
.btn:disabled { opacity: 0.4; cursor: not-allowed; }

@media (hover: hover) and (pointer: fine) {
  .btn:hover:not(:disabled):not(.btn-primary):not(.btn-danger),
  .icon-btn:hover:not(:disabled),
  .proj-pill:hover:not(.active),
  .crumb-btn:hover,
  .list-toggle-btn:hover,
  .list-row:hover:not(.active),
  .card-btn:hover {
    background: var(--surface-muted);
  }
  .tab-btn:hover:not(.active) {
    color: var(--ink);
    background: rgba(239, 236, 228, 0.55);
  }
  .file-chip:hover {
    background: var(--accent-soft);
  }
}

/* Lists (Safari flex-shrink safe) */
.list {
  display: flex; flex-direction: column; flex-shrink: 0;
  background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius-lg); overflow: visible;
}
.list-row {
  min-height: 52px; padding: 11px 13px; font-size: 14.5px; width: 100%; flex-shrink: 0;
  border: 0; border-bottom: 1px solid var(--line);
  background: transparent; color: var(--ink); font-family: inherit; text-align: left;
  display: flex; align-items: center; justify-content: space-between; gap: 10px; cursor: pointer;
}
.list-row:first-child { border-top-left-radius: var(--radius-lg); border-top-right-radius: var(--radius-lg); }
.list-row:last-child { border-bottom: 0; border-bottom-left-radius: var(--radius-lg); border-bottom-right-radius: var(--radius-lg); }
.list-row:active { background: var(--surface-muted); }
.list-row.active { background: var(--accent-soft); color: var(--accent); font-weight: 500; }
.list[data-loading="true"] { opacity: 0.62; pointer-events: none; }
.list-row-main { flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px; overflow: hidden; }
.list-row-icon {
  flex-shrink: 0; min-width: 24px; height: 22px; border-radius: 6px;
  display: inline-flex; align-items: center; justify-content: center;
  background: var(--bg); color: var(--ink-muted); font-size: 10.5px; font-weight: 600; font-family: var(--font-mono);
}
.list-row-icon.dir { background: var(--accent-soft); color: var(--accent); }
.list-row-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; line-height: 1.42; }
.list-row-meta { flex-shrink: 0; display: inline-flex; align-items: center; gap: 6px; color: var(--ink-muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.list-row-chevron { font-size: 17px; line-height: 1; color: var(--ink-muted); }
.list-toggle-btn {
  flex-shrink: 0; width: 100%; min-height: 44px; padding: 8px 14px;
  border: 1px dashed var(--line); border-radius: var(--radius-md);
  background: transparent; color: var(--ink-muted); font-size: 12.5px; cursor: pointer; text-align: center;
}

/* Composer */
.composer {
  padding: 7px calc(env(safe-area-inset-right, 0px) + 12px) 9px calc(env(safe-area-inset-left, 0px) + 12px);
  background: var(--surface); border-top: 1px solid var(--line);
  display: flex; flex-direction: column; gap: 6px; flex-shrink: 0;
}
.composer-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.select {
  max-width: 66%; min-height: 36px; padding: 4px 10px; border: 1px solid var(--line);
  border-radius: 999px; background: var(--bg); color: var(--ink-muted); font-size: 13px;
}
@media (pointer: coarse) {
  input, textarea, select, .select { font-size: 16px; }
}
.readonly-hint { font-size: 11.5px; color: var(--ink-muted); }
.composer-row { display: flex; gap: 8px; align-items: flex-end; }
.composer-input { flex: 1; min-height: 44px; max-height: 108px; resize: none; }

/* Bottom Tabbar (4 Tabs, >= 44pt) */
.tabbar {
  display: grid; grid-template-columns: repeat(4, 1fr); gap: 3px;
  background: rgba(255, 255, 255, 0.96); border-top: 1px solid var(--line);
  padding: 5px calc(env(safe-area-inset-right, 0px) + 6px) calc(env(safe-area-inset-bottom, 0px) + 5px) calc(env(safe-area-inset-left, 0px) + 6px); flex-shrink: 0;
}
.tab-btn {
  min-height: 46px; padding: 4px 2px; border: 0; background: transparent; color: var(--ink-muted);
  font-size: 11.5px; font-weight: 500; border-radius: var(--radius-md); cursor: pointer;
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px;
  position: relative;
  transition: transform 150ms var(--ease-out), background-color 150ms ease, color 150ms ease;
}
.tab-btn.active { color: var(--ink); background: var(--surface-muted); font-weight: 500; }
.tab-dot {
  position: absolute; top: 5px; right: 12px; width: 7px; height: 7px;
  border-radius: 999px; background: var(--accent);
}

/* Sheets & Previewer */
.sheet {
  position: fixed; inset: 0; background: rgba(28, 27, 24, 0.36);
  display: flex; align-items: flex-end; z-index: 30;
  opacity: 0; visibility: hidden; pointer-events: none;
  transition: opacity 190ms var(--ease-out), visibility 0ms linear 190ms;
}
.sheet.open {
  opacity: 1; visibility: visible; pointer-events: auto;
  transition: opacity 240ms var(--ease-out), visibility 0ms linear 0ms;
}
.sheet-panel {
  width: 100%; max-height: 92dvh; background: var(--bg); border-radius: 18px 18px 0 0;
  border-top: 1px solid var(--line); display: flex; flex-direction: column; overflow: hidden;
  transform: translateY(100%);
  transition: transform 190ms var(--ease-out);
}
.sheet.open .sheet-panel {
  transform: translateY(0);
  transition: transform 280ms var(--ease-drawer);
}
.sheet-panel[data-dragging="true"] {
  transition: none !important;
}
.sheet-grabber {
  background: var(--surface); padding: 7px 0 2px; display: flex; justify-content: center;
  touch-action: none; cursor: grab; flex-shrink: 0;
}
.sheet-grabber-bar {
  width: 36px; height: 4px; border-radius: 999px; background: rgba(28, 27, 24, 0.18);
}
.sheet-head {
  padding: 4px 10px 8px; background: var(--surface); border-bottom: 1px solid var(--line);
  display: flex; align-items: center; gap: 8px; flex-shrink: 0;
}
.sheet-title-wrap { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.sheet-title {
  font-weight: 600; font-size: 14.5px; line-height: 1.4; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.sheet-sub { font-size: 11px; min-height: 16px; color: var(--ink-muted); font-family: var(--font-mono); font-variant-numeric: tabular-nums; }
.sheet-body {
  flex: 1; min-height: 0; overflow-y: auto; -webkit-overflow-scrolling: touch; scrollbar-gutter: stable;
  overscroll-behavior: contain;
  padding: 12px calc(env(safe-area-inset-right, 0px) + 14px) calc(env(safe-area-inset-bottom, 0px) + 22px) calc(env(safe-area-inset-left, 0px) + 14px);
  display: flex; flex-direction: column; gap: 10px;
}
.crumb-row {
  display: flex; flex-wrap: nowrap; align-items: center; gap: 5px;
  overflow-x: auto; -webkit-overflow-scrolling: touch; touch-action: pan-x; overscroll-behavior-x: contain;
  flex-shrink: 0; padding-bottom: 2px;
}
.crumb-btn {
  min-height: 36px; padding: 4px 10px; border: 1px solid var(--line); border-radius: 8px;
  background: var(--surface); color: var(--ink); font-size: 13px; cursor: pointer;
  flex-shrink: 0; white-space: nowrap;
}
.crumb-sep { color: var(--ink-muted); font-size: 12px; flex-shrink: 0; }

/* Preview Content Styles */
.preview-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-shrink: 0; }
.preview-toolbar .btn { min-width: 82px; }
.btn[data-copied="true"] { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); }
.md-view {
  background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius-lg);
  padding: 14px; font-size: 14.5px; line-height: 1.65; overflow-wrap: anywhere; min-width: 0;
}
.md-view h1, .md-view h2, .md-view h3 { margin: 12px 0 6px; line-height: 1.3; letter-spacing: -0.01em; }
.md-view h1 { font-size: 19px; }
.md-view h2 { font-size: 16.5px; }
.md-view h3 { font-size: 15px; }
.md-view p { margin: 6px 0; }
.md-view ul, .md-view ol { margin: 6px 0; padding-left: 20px; }
.md-view code {
  font-family: var(--font-mono); font-size: 12.5px; background: var(--bg);
  padding: 1px 5px; border-radius: 5px;
}
.md-view pre {
  margin: 8px 0; padding: 10px; border-radius: var(--radius-sm); background: var(--bg);
  border: 1px solid var(--line); overflow-x: auto; font-family: var(--font-mono); font-size: 12px;
}
.md-view pre code { background: transparent; padding: 0; }
.md-view blockquote {
  margin: 8px 0; padding: 4px 10px; border-left: 3px solid var(--accent);
  color: var(--ink-muted); background: var(--bg); border-radius: 0 8px 8px 0;
}
.code-wrap {
  background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius-lg);
  overflow-x: auto; -webkit-overflow-scrolling: touch; overscroll-behavior: contain; font-family: var(--font-mono); font-size: 12px;
}
.code-line { display: flex; padding: 1px 10px; min-width: max-content; }
.code-ln { width: 38px; color: var(--ink-muted); user-select: none; text-align: right; padding-right: 10px; flex-shrink: 0; font-variant-numeric: tabular-nums; }
.code-txt { white-space: pre; }
.img-stage {
  background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius-lg);
  min-height: 200px; display: flex; align-items: center; justify-content: center;
  padding: 10px; overflow: auto; -webkit-overflow-scrolling: touch; text-align: center;
}
.img-stage img { max-width: 100%; height: auto; border-radius: 8px; display: block; margin: 0 auto; cursor: zoom-in; }
.img-stage.zoomed img { max-width: none; width: 185%; cursor: zoom-out; }
.pdf-frame {
  width: 100%; height: 62dvh; border: 1px solid var(--line); border-radius: var(--radius-lg);
  background: var(--surface);
}
.csv-wrap {
  background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius-lg);
  overflow: auto; max-height: 64dvh; -webkit-overflow-scrolling: touch; overscroll-behavior: contain;
}
.csv-table { width: 100%; border-collapse: collapse; font-size: 12.5px; font-variant-numeric: tabular-nums; }
.csv-table th, .csv-table td {
  padding: 7px 10px; border-bottom: 1px solid var(--line); border-right: 1px solid var(--line);
  text-align: left; white-space: nowrap;
}
.csv-table th { position: sticky; top: 0; background: var(--bg); font-weight: 600; z-index: 1; }

/* Toast */
.toast {
  position: fixed; left: 50%; bottom: calc(env(safe-area-inset-bottom, 0px) + 74px);
  transform: translate(-50%, 8px) scale(0.96); transform-origin: bottom center;
  background: var(--ink); color: #F7F6F2;
  padding: 8px 14px; border-radius: 999px; font-size: 13px; opacity: 0;
  pointer-events: none;
  transition: opacity 160ms var(--ease-out), transform 160ms var(--ease-out);
  z-index: 50; max-width: 90vw;
}
.toast.show {
  opacity: 1;
  transform: translate(-50%, 0) scale(1);
  transition: opacity 240ms var(--ease-out), transform 260ms var(--ease-out);
}

@media (prefers-reduced-motion: reduce) {
  .btn, .icon-btn, .file-chip, .card-btn, .proj-pill, .tab-btn, .crumb-btn, .list-toggle-btn, .list-row {
    transition: background-color 140ms ease, opacity 140ms ease;
  }
  .btn:active:not(:disabled), .icon-btn:active:not(:disabled), .file-chip:active, .card-btn:active,
  .proj-pill:active:not(:disabled), .crumb-btn:active:not(:disabled), .list-toggle-btn:active:not(:disabled), .tab-btn:active:not(:disabled) {
    transform: none;
  }
  .sheet-panel, .sheet.open .sheet-panel {
    transform: none;
    transition: none;
  }
  .toast, .toast.show {
    transform: translateX(-50%);
    transition: opacity 160ms ease;
  }
}

/* Dev-only Break-UI Toggle (never rendered unless ?data= on loopback) */
.break-ui-toggle {
  position: fixed; left: 50%; bottom: calc(env(safe-area-inset-bottom, 0px) + 60px);
  transform: translateX(-50%); z-index: 60; display: inline-flex; align-items: center; gap: 2px;
  padding: 3px; border-radius: 999px; background: rgba(226, 224, 218, 0.94);
  border: 1px solid rgba(28, 27, 24, 0.14); box-shadow: 0 4px 14px rgba(0, 0, 0, 0.1);
  max-width: calc(100vw - 16px); overflow-x: auto; font-family: system-ui, -apple-system, sans-serif;
}
.break-ui-seg {
  border: 0; background: transparent; color: #525049; font-size: 11px; font-weight: 500;
  padding: 4px 8px; border-radius: 999px; cursor: pointer; white-space: nowrap; flex-shrink: 0;
}
.break-ui-seg.active { background: #FFFFFF; color: #1C1B18; font-weight: 600; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08); }
`;
