import { MOBILE_WEB_OVERLAY_CSS } from "./mobile-web-styles-overlay";
import { MOBILE_WEB_RESPONSIVE_CSS } from "./mobile-web-styles-responsive";

const MOBILE_WEB_BASE_CSS = `
:root {
  color-scheme: light dark;
  --shell-backdrop: #EAE7DF;
  --bg: #FAF8F3;
  --surface: #F4F2EB;
  --surface-muted: #ECE9E0;
  --surface-glass: rgba(250, 248, 243, 0.94);
  --press-wash: rgba(236, 233, 224, 0.72);
  --line: #DDD9CE; --line-strong: #C9C4B6;
  --scrim: rgba(31, 30, 26, 0.36);
  --ink: #1F1E1A; --ink-muted: #5A574E; --ink-subtle: #7A766B;
  --on-ink: #FAF8F3; --on-ink-line: rgba(250, 248, 243, 0.16);
  --user-bubble: #EFE9DD; --user-bubble-border: #DDD4C4;
  --user-bubble-ink: #1F1E1A; --user-bubble-line: rgba(31, 30, 26, 0.12);
  --accent: #2F6655; --accent-soft: #E2EDE8; --accent-wash: #E6F0EE;
  --warn: #B47422; --warn-soft: #F7EFE2;
  --danger: #B83B3B; --danger-soft: #F9ECEC;
  --danger-line: #E5C1C1; --danger-press: #F2D8D8;
  --radius-dialog: 18px; --radius-lg: 14px; --radius-md: 8px; --radius-sm: 6px;
  --font-sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif;
  --font-mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  --ease-out: cubic-bezier(0.23, 1, 0.32, 1);
  --ease-in-out: cubic-bezier(0.77, 0, 0.175, 1);
  --ease-drawer: cubic-bezier(0.32, 0.72, 0, 1);
}
@media (prefers-color-scheme: dark) {
  :root {
    --shell-backdrop: #0E0E0C;
    --bg: #141412;
    --surface: #1C1C19;
    --surface-muted: #282824;
    --surface-glass: rgba(28, 28, 25, 0.92);
    --press-wash: rgba(40, 40, 36, 0.7);
    --line: rgba(237, 235, 229, 0.1); --line-strong: rgba(237, 235, 229, 0.2);
    --scrim: rgba(0, 0, 0, 0.56);
    --ink: #EDEBE5; --ink-muted: #A29E93; --ink-subtle: #8C887D;
    --on-ink: #141412; --on-ink-line: rgba(20, 20, 18, 0.18);
    --user-bubble: #2D2A24; --user-bubble-border: #433E35;
    --user-bubble-ink: #F2EFE7; --user-bubble-line: rgba(242, 239, 231, 0.14);
    --accent: #86C39B; --accent-soft: rgba(134, 195, 155, 0.14); --accent-wash: rgba(134, 195, 155, 0.05);
    --warn: #D99B4E; --warn-soft: rgba(217, 155, 78, 0.16);
    --danger: #E8907D; --danger-soft: rgba(232, 144, 125, 0.14);
    --danger-line: rgba(232, 144, 125, 0.34); --danger-press: rgba(232, 144, 125, 0.24);
  }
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
  font-family: var(--font-sans); font-size: 14px; line-height: 1.5;
  -webkit-font-smoothing: antialiased; overscroll-behavior: none;
}
:where(a:any-link, button, input, select, textarea, summary, [role="button"]):focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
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
  border-radius: var(--radius-dialog); padding: 24px 20px; display: flex; flex-direction: column; gap: 16px;
}
.brand-kicker { font-size: 12px; letter-spacing: 0.14em; text-transform: uppercase; color: var(--ink-subtle); }
.brand-title { margin: 0; font-size: 22px; font-weight: 600; letter-spacing: -0.02em; text-wrap: balance; }
.brand-sub { margin: 0; font-size: 13px; color: var(--ink-muted); }
.field { display: flex; flex-direction: column; gap: 6px; }
.field label { font-size: 12px; color: var(--ink-muted); }
.input {
  width: 100%; min-height: 44px; padding: 8px 12px; border: 1px solid var(--line);
  border-radius: var(--radius-md); background: var(--bg); color: var(--ink);
  font-size: 16px; font-family: inherit;
}
.input:focus { border-color: var(--accent); background: var(--surface); }
.code-input { text-align: center; font-size: 22px; letter-spacing: 0.32em; font-family: var(--font-mono); }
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
  background: var(--surface-glass); border-bottom: 1px solid var(--line);
  display: flex; align-items: center; gap: 8px; flex-shrink: 0;
  backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
}
.session-title {
  flex: 1; min-width: 0; font-weight: 600; font-size: 16px; letter-spacing: -0.01em;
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
  font-size: 12px; padding: 2px 8px; min-width: 42px; text-align: center; border-radius: 999px; font-weight: 600; flex-shrink: 0;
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
  max-width: 90%; min-width: 0; padding: 10px 12px; border-radius: var(--radius-lg);
  border: 1px solid var(--line); background: var(--surface);
  white-space: pre-wrap; overflow-wrap: anywhere; font-size: 14px; line-height: 1.55;
}
.msg-body { min-width: 0; overflow-wrap: anywhere; }
.msg.user {
  align-self: flex-end; background: var(--user-bubble); color: var(--user-bubble-ink); border-color: var(--user-bubble-border);
  border-bottom-right-radius: var(--radius-sm);
}
.msg.assistant { align-self: flex-start; border-bottom-left-radius: var(--radius-sm); }
.trace {
  margin-bottom: 6px; padding: 6px 10px; border-radius: var(--radius-sm);
  background: var(--bg); border: 1px solid var(--line); font-size: 12px; color: var(--ink-muted);
}
.trace summary { cursor: pointer; font-weight: 500; }
.trace-item { margin-top: 4px; font-family: var(--font-mono); font-size: 12px; overflow-wrap: anywhere; }

/* File Path Chips in Chat */
.file-chips {
  display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; padding-top: 8px;
  border-top: 1px solid var(--line);
}
.msg.user .file-chips { border-top-color: var(--user-bubble-line); }
.file-chip {
  min-height: 36px; max-width: 100%; padding: 4px 10px; border-radius: 999px;
  border: 1px solid var(--line); background: var(--bg); color: var(--accent);
  font-size: 12px; font-weight: 500; cursor: pointer; display: inline-flex;
  align-items: center; gap: 6px; font-family: var(--font-mono);
  transition: transform 150ms var(--ease-out), background-color 150ms ease;
}
.file-chip:active { background: var(--accent-soft); transform: scale(0.97); transition-duration: 100ms; }
.file-chip-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 240px; }

/* Inline Image Gallery in Chat */
.img-gallery { display: grid; gap: 6px; margin-top: 8px; }
.img-gallery.cols-1 { grid-template-columns: 1fr; }
.img-gallery.cols-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.img-gallery.cols-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.img-tile {
  position: relative; padding: 0; border: 1px solid var(--line); border-radius: var(--radius-sm);
  background: var(--bg); overflow: hidden; cursor: pointer; display: flex; flex-direction: column;
  text-align: left; color: var(--ink-muted); min-height: 72px;
}
.img-tile img { width: 100%; aspect-ratio: 4 / 3; object-fit: cover; display: block; background: var(--surface-muted); }
.img-gallery.cols-1 .img-tile img { aspect-ratio: auto; max-height: 220px; object-fit: contain; }
.img-tile.missing { align-items: center; justify-content: center; padding: 10px; border-style: dashed; cursor: default; }
.img-tile-cap {
  font-size: 12px; line-height: 1.3; padding: 4px 6px; width: 100%;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; background: var(--surface);
}

/* Alerts & Slim Cards */
.chat-alerts {
  flex-shrink: 0; max-height: 46%; overflow-y: auto; overscroll-behavior: contain; scrollbar-gutter: stable;
  padding: 8px calc(env(safe-area-inset-right, 0px) + 14px) 8px calc(env(safe-area-inset-left, 0px) + 14px);
  display: flex; flex-direction: column; gap: 8px;
  background: var(--bg); border-bottom: 1px solid var(--line);
}
.chat-alerts:empty { display: none; }
.alert-card, .card {
  background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius-lg);
  padding: 12px 14px; display: flex; flex-direction: column; gap: 7px; text-align: left; flex-shrink: 0;
}
.alert-card { border-color: var(--accent); background: var(--accent-wash); }
.card-btn { width: 100%; cursor: pointer; font: inherit; color: inherit; transition: transform 150ms var(--ease-out), background-color 150ms ease; }
.card-btn:active { background: var(--bg); transform: scale(0.985); transition-duration: 100ms; }
.card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; min-width: 0; }
.card-head > .card-title { flex: 1; min-width: 0; }
.card-title { font-weight: 600; font-size: 14px; line-height: 1.42; overflow-wrap: anywhere; min-width: 0; }
.card-sub { font-size: 12px; line-height: 1.45; color: var(--ink-muted); overflow-wrap: anywhere; min-width: 0; }
.card-body { font-size: 13px; line-height: 1.48; color: var(--ink); white-space: pre-wrap; overflow-wrap: anywhere; min-width: 0; }
.clamp-2 {
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; line-height: 1.45;
}
.empty-card {
  padding: 24px 16px; text-align: center; color: var(--ink-muted); font-size: 13px;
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
  font-size: 12px; padding: 2px 8px; min-width: 24px; text-align: center; border-radius: 999px; background: var(--surface-muted);
  color: var(--ink-muted); font-weight: 500; flex-shrink: 0; white-space: nowrap; font-variant-numeric: tabular-nums;
}
.pill.accent { background: var(--accent-soft); color: var(--accent); }
.pill.warn { background: var(--warn-soft); color: var(--warn); }

/* Horizontal Project Strip */
.proj-strip {
  display: flex; gap: 8px; overflow-x: auto; -webkit-overflow-scrolling: touch;
  touch-action: pan-x; overscroll-behavior-x: contain;
  padding-bottom: 2px; flex-shrink: 0; scrollbar-width: none;
}
.proj-strip::-webkit-scrollbar { display: none; }
.proj-pill {
  min-height: 44px; max-width: 260px; padding: 0 12px; border-radius: 999px; border: 1px solid var(--line);
  background: var(--surface); color: var(--ink); font-size: 13px; font-weight: 500;
  cursor: pointer; flex-shrink: 0; display: inline-block; line-height: 42px;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  transition: transform 150ms var(--ease-out), background-color 150ms ease, color 150ms ease;
}
.proj-pill.active { background: var(--ink); color: var(--on-ink); border-color: var(--ink); }

/* Buttons & Controls */
.btn-row { display: flex; flex-wrap: wrap; gap: 8px; flex-shrink: 0; }
.btn-stack { display: flex; flex-direction: column; gap: 8px; margin-top: 2px; flex-shrink: 0; }
.btn {
  min-height: 44px; padding: 0 12px; border: 1px solid var(--line); border-radius: var(--radius-md);
  background: var(--surface); color: var(--ink); font-size: 14px; font-weight: 500;
  cursor: pointer; flex-shrink: 0; display: inline-flex; align-items: center; justify-content: center;
  text-decoration: none;
  transition: transform 150ms var(--ease-out), background-color 150ms ease, border-color 150ms ease, opacity 150ms ease;
}
.btn-sm { min-height: 36px; padding: 0 12px; font-size: 12px; }
.btn-primary { background: var(--ink); color: var(--on-ink); border-color: var(--ink); }
.btn-danger { background: var(--danger-soft); color: var(--danger); border-color: var(--danger-line); }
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
.btn-danger:active:not(:disabled) { background: var(--danger-press); }
.proj-pill:active:not(.active) { background: var(--surface-muted); }
.crumb-btn:active, .list-toggle-btn:active { background: var(--surface-muted); }
.tab-btn:active:not(.active) { background: var(--press-wash); }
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
    background: var(--press-wash);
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
  min-height: 52px; padding: 12px; font-size: 14px; width: 100%; flex-shrink: 0;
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
  flex-shrink: 0; min-width: 24px; height: 22px; border-radius: var(--radius-sm);
  display: inline-flex; align-items: center; justify-content: center;
  background: var(--bg); color: var(--ink-muted); font-size: 12px; font-weight: 600; font-family: var(--font-mono);
}
.list-row-icon.dir { background: var(--accent-soft); color: var(--accent); }
.list-row-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; line-height: 1.42; }
.list-row-meta { flex-shrink: 0; display: inline-flex; align-items: center; gap: 6px; color: var(--ink-muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.list-row-chevron { font-size: 16px; line-height: 1; color: var(--ink-subtle); }
.list-toggle-btn {
  flex-shrink: 0; width: 100%; min-height: 44px; padding: 8px 16px;
  border: 1px dashed var(--line); border-radius: var(--radius-md);
  background: transparent; color: var(--ink-muted); font-size: 12px; cursor: pointer; text-align: center;
}

/* Composer */
.composer {
  padding: 8px calc(env(safe-area-inset-right, 0px) + 12px) 8px calc(env(safe-area-inset-left, 0px) + 12px);
  background: var(--surface); border-top: 1px solid var(--line);
  display: flex; flex-direction: column; gap: 6px; flex-shrink: 0;
}
.composer-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.select {
  max-width: 66%; min-height: 36px; padding: 4px 10px; border: 1px solid var(--line);
  border-radius: var(--radius-md); background: var(--bg); color: var(--ink-muted); font-size: 13px;
}
@media (pointer: coarse) {
  input, textarea, select, .select { font-size: 16px; }
}
.readonly-hint { font-size: 12px; color: var(--ink-subtle); }
.composer-row { display: flex; gap: 8px; align-items: flex-end; }
.composer-input { flex: 1; min-height: 44px; max-height: 108px; resize: none; }

/* Bottom Tabbar (4 Tabs, >= 44pt) */
.tabbar {
  display: grid; grid-template-columns: repeat(4, 1fr); gap: 4px;
  background: var(--surface-glass); border-top: 1px solid var(--line);
  padding: 6px calc(env(safe-area-inset-right, 0px) + 6px) calc(env(safe-area-inset-bottom, 0px) + 6px) calc(env(safe-area-inset-left, 0px) + 6px); flex-shrink: 0;
}
.tab-btn {
  min-height: 46px; padding: 4px 2px; border: 0; background: transparent; color: var(--ink-muted);
  font-size: 12px; font-weight: 500; border-radius: var(--radius-md); cursor: pointer;
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px;
  position: relative;
  transition: transform 150ms var(--ease-out), background-color 150ms ease, color 150ms ease;
}
.tab-btn.active { color: var(--ink); background: var(--surface-muted); font-weight: 500; }
.tab-dot {
  position: absolute; top: 6px; right: 12px; width: 7px; height: 7px;
  border-radius: 999px; background: var(--accent);
}
`;

export const MOBILE_WEB_CSS = `${MOBILE_WEB_BASE_CSS}\n${MOBILE_WEB_OVERLAY_CSS}\n${MOBILE_WEB_RESPONSIVE_CSS}`;
