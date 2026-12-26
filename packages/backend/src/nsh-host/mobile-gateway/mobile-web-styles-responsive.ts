// Responsive tablet (M3 Medium >= 600px) and expanded/desktop (M3 Expanded >= 840px) styles.
export const MOBILE_WEB_RESPONSIVE_CSS = `
/* M3 Medium (600px - 839px): Portrait tablet reading stage */
@media (min-width: 600px) {
  html,
  body {
    background: var(--shell-backdrop);
  }
  body {
    display: flow-root;
    box-sizing: border-box;
    height: 100dvh;
    padding:
      max(12px, env(safe-area-inset-top, 0px))
      max(12px, env(safe-area-inset-right, 0px))
      max(12px, env(safe-area-inset-bottom, 0px))
      max(12px, env(safe-area-inset-left, 0px));
  }
  .pair-screen {
    min-height: 100%;
    padding: 20px 12px;
  }
  .pair-card {
    max-width: 420px;
    padding: 28px 24px;
  }
  .app-screen {
    width: 100%;
    max-width: 680px;
    height: 100%;
    margin: 0 auto;
    background: var(--bg);
    border: 1px solid var(--line);
    border-radius: var(--radius-lg);
  }
  .topbar {
    min-height: 52px;
    padding: 8px 20px;
  }
  .chat-alerts {
    padding: 12px 20px;
  }
  .chat-feed,
  .view-scroll {
    padding: 16px 20px 20px;
    scroll-padding-bottom: 72px;
  }
  .msg {
    max-width: 84%;
  }
  .composer {
    padding: 12px 20px;
  }
  .tabbar {
    padding: 8px 16px;
  }
  .sheet {
    align-items: center;
    justify-content: center;
    padding:
      calc(env(safe-area-inset-top, 0px) + 20px)
      calc(env(safe-area-inset-right, 0px) + 20px)
      calc(env(safe-area-inset-bottom, 0px) + 20px)
      calc(env(safe-area-inset-left, 0px) + 20px);
  }
  .sheet-panel {
    max-width: 640px;
    max-height: 84dvh;
    border-radius: var(--radius-dialog);
    border: 1px solid var(--line);
  }
  .sheet-body {
    padding: 16px 20px 24px;
  }
}

/* M3 Expanded (>= 840px): Persistent 280px session rail + centered 760px reading column */
@media (min-width: 840px) {
  body {
    padding:
      max(16px, env(safe-area-inset-top, 0px))
      max(16px, env(safe-area-inset-right, 0px))
      max(16px, env(safe-area-inset-bottom, 0px))
      max(16px, env(safe-area-inset-left, 0px));
  }
  .app-screen {
    width: min(760px, calc(100% - 296px));
    max-width: 760px;
    height: 100%;
    margin: 0 auto 0 max(296px, calc(50% - 232px));
  }
  #btn-sessions {
    display: none;
  }
  #app-screen:not([hidden]) ~ #session-sheet {
    position: fixed;
    inset:
      max(16px, env(safe-area-inset-top, 0px))
      auto
      max(16px, env(safe-area-inset-bottom, 0px))
      max(16px, env(safe-area-inset-left, 0px));
    width: 280px;
    background: transparent;
    display: flex;
    align-items: stretch;
    justify-content: flex-start;
    padding: 0;
    opacity: 1;
    visibility: visible;
    pointer-events: auto;
    z-index: 10;
    transition: none;
  }
  #app-screen:not([hidden]) ~ #session-sheet .sheet-panel {
    width: 100%;
    max-width: none;
    height: 100%;
    max-height: none;
    transform: none;
    transition: none;
    border-radius: var(--radius-lg);
    border: 1px solid var(--line);
    background: var(--surface);
  }
  #app-screen:not([hidden]) ~ #session-sheet .sheet-grabber,
  #app-screen:not([hidden]) ~ #session-sheet #session-sheet-close {
    display: none;
  }
  #app-screen:not([hidden]) ~ #session-sheet .sheet-head {
    padding: 12px 16px;
  }
  #app-screen:not([hidden]) ~ #session-sheet .sheet-body {
    padding: 12px 16px 20px;
  }
  #file-sheet .sheet-panel {
    max-width: 760px;
  }
}
`;
