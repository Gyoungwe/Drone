// Sheets, previews, toast and reduced-motion overrides for the mobile page.
export const MOBILE_WEB_OVERLAY_CSS = `
/* Sheets & Previewer */
.sheet {
  position: fixed; inset: 0; background: var(--scrim);
  display: flex; align-items: flex-end; z-index: 30;
  opacity: 0; visibility: hidden; pointer-events: none;
  transition: opacity 190ms var(--ease-out), visibility 0ms linear 190ms;
}
.sheet.open {
  opacity: 1; visibility: visible; pointer-events: auto;
  transition: opacity 240ms var(--ease-out), visibility 0ms linear 0ms;
}
.sheet-panel {
  width: 100%; max-height: 92dvh; background: var(--bg); border-radius: var(--radius-dialog) var(--radius-dialog) 0 0;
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
  width: 36px; height: 4px; border-radius: 999px; background: var(--line-strong);
}
.sheet-head {
  padding: 4px 10px 8px; background: var(--surface); border-bottom: 1px solid var(--line);
  display: flex; align-items: center; gap: 8px; flex-shrink: 0;
}
.sheet-title-wrap { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.sheet-title {
  font-weight: 600; font-size: 14px; line-height: 1.4; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.sheet-sub { font-size: 12px; min-height: 16px; color: var(--ink-muted); font-family: var(--font-mono); font-variant-numeric: tabular-nums; }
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
  min-height: 36px; padding: 4px 10px; border: 1px solid var(--line); border-radius: var(--radius-md);
  background: var(--surface); color: var(--ink); font-size: 13px; cursor: pointer;
  flex-shrink: 0; white-space: nowrap;
}
.crumb-sep { color: var(--ink-muted); font-size: 12px; flex-shrink: 0; }

/* Preview Content Styles */
.preview-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-shrink: 0; }
.preview-toolbar .btn { min-width: 82px; }
.copy-btn { width: 6.5em; font-variant-numeric: tabular-nums; }
.btn[data-copied="true"] { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); }
.md-view {
  background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius-lg);
  padding: 16px; font-size: 14px; line-height: 1.65; overflow-wrap: anywhere; min-width: 0;
}
.md-view h1, .md-view h2, .md-view h3 { margin: 12px 0 6px; line-height: 1.3; letter-spacing: -0.01em; text-wrap: balance; }
.md-view h1 { font-size: 20px; }
.md-view h2 { font-size: 16px; }
.md-view h3 { font-size: 14px; }
.md-view p, .md-view li { text-wrap: pretty; }
.md-view p { margin: 6px 0; }
.md-view ul, .md-view ol { margin: 6px 0; padding-left: 20px; }
.md-view code {
  font-family: var(--font-mono); font-size: 12px; background: var(--bg);
  padding: 2px 6px; border-radius: var(--radius-sm);
}
.md-view pre {
  margin: 8px 0; padding: 10px; border-radius: var(--radius-sm); background: var(--bg);
  border: 1px solid var(--line); overflow-x: auto; font-family: var(--font-mono); font-size: 12px;
}
.md-view pre code { background: transparent; padding: 0; }
.md-view blockquote {
  margin: 8px 0; padding: 4px 10px; border-left: 3px solid var(--accent);
  color: var(--ink-muted); background: var(--bg); border-radius: 0 var(--radius-md) var(--radius-md) 0;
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
.img-stage img { max-width: 100%; height: auto; border-radius: var(--radius-md); display: block; margin: 0 auto; cursor: zoom-in; }
.img-stage.zoomed img { max-width: none; width: 185%; cursor: zoom-out; }
.pdf-frame {
  width: 100%; height: 62dvh; border: 1px solid var(--line); border-radius: var(--radius-lg);
  background: var(--surface);
}
.csv-wrap {
  background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius-lg);
  overflow: auto; max-height: 64dvh; -webkit-overflow-scrolling: touch; overscroll-behavior: contain;
}
.csv-table { width: 100%; border-collapse: collapse; font-size: 12px; font-variant-numeric: tabular-nums; }
.csv-table th, .csv-table td {
  padding: 7px 10px; border-bottom: 1px solid var(--line); border-right: 1px solid var(--line);
  text-align: left; white-space: nowrap;
}
.csv-table th { position: sticky; top: 0; background: var(--bg); font-weight: 600; z-index: 1; }

/* Toast */
.toast {
  position: fixed; left: 50%; bottom: calc(env(safe-area-inset-bottom, 0px) + 74px);
  transform: translate(-50%, 8px) scale(0.96); transform-origin: bottom center;
  background: var(--ink); color: var(--on-ink);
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
`;
