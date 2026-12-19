// Bottom sheets (drag-to-dismiss with momentum) and the toast timer that pauses while the tab is hidden.
export const MOBILE_WEB_SHEETS_JS = `
const TOAST_MS = 2600;
const SHEET_DRAG_CLOSE_PX = 96;
const SHEET_FLICK_MIN_PX = 18;
const SHEET_FLICK_VELOCITY = 0.11;
const SHEET_OVERDRAG_DAMPING = 0.18;
const toastClock = { timer: null, remainingMs: 0, startedAt: 0 };

function clearToastTimer() {
  if (toastClock.timer) { clearTimeout(toastClock.timer); toastClock.timer = null; }
}
function armToastTimer(ms) {
  clearToastTimer();
  toastClock.remainingMs = ms;
  toastClock.startedAt = Date.now();
  toastClock.timer = setTimeout(() => {
    toastClock.remainingMs = 0;
    els.toast.classList.remove("show");
  }, ms);
}
function showToast(msg) {
  els.toast.textContent = String(msg || "");
  els.toast.classList.add("show");
  if (document.hidden) {
    clearToastTimer();
    toastClock.remainingMs = TOAST_MS;
  } else {
    armToastTimer(TOAST_MS);
  }
}
function onToastVisibilityChange() {
  if (!els.toast.classList.contains("show")) return;
  if (document.hidden) {
    const elapsed = Date.now() - toastClock.startedAt;
    toastClock.remainingMs = Math.max(400, toastClock.remainingMs - elapsed);
    clearToastTimer();
  } else if (toastClock.remainingMs > 0) {
    armToastTimer(toastClock.remainingMs);
  }
}

function closeSheet(sheetEl) {
  const panel = sheetEl.querySelector && sheetEl.querySelector(".sheet-panel");
  if (panel) {
    panel.removeAttribute("data-dragging");
    panel.style.transform = "";
  }
  sheetEl.classList.remove("open");
}

function wireSheetGestures(sheetEl) {
  sheetEl.addEventListener("click", (ev) => { if (ev.target === sheetEl) closeSheet(sheetEl); });
  const panel = sheetEl.querySelector && sheetEl.querySelector(".sheet-panel");
  const handle = sheetEl.querySelector && sheetEl.querySelector(".sheet-grabber");
  if (!panel || !handle) return;
  const drag = { pointerId: null, startY: 0, startTime: 0, dy: 0 };
  handle.addEventListener("pointerdown", (ev) => {
    if (drag.pointerId !== null || (ev.pointerType === "mouse" && ev.button !== 0)) return;
    drag.pointerId = ev.pointerId;
    drag.startY = ev.clientY;
    drag.startTime = Date.now();
    drag.dy = 0;
    panel.setAttribute("data-dragging", "true");
    handle.setPointerCapture(ev.pointerId);
  });
  handle.addEventListener("pointermove", (ev) => {
    if (ev.pointerId !== drag.pointerId) return;
    const rawDy = ev.clientY - drag.startY;
    drag.dy = rawDy < 0 ? rawDy * SHEET_OVERDRAG_DAMPING : rawDy;
    panel.style.transform = "translateY(" + drag.dy.toFixed(1) + "px)";
  });
  const finishDrag = (ev, cancelled) => {
    if (ev.pointerId !== drag.pointerId) return;
    drag.pointerId = null;
    panel.removeAttribute("data-dragging");
    panel.style.transform = "";
    if (cancelled) return;
    const velocity = drag.dy / Math.max(1, Date.now() - drag.startTime);
    if (drag.dy > SHEET_DRAG_CLOSE_PX || (drag.dy > SHEET_FLICK_MIN_PX && velocity > SHEET_FLICK_VELOCITY)) closeSheet(sheetEl);
  };
  handle.addEventListener("pointerup", (ev) => finishDrag(ev, false));
  handle.addEventListener("pointercancel", (ev) => finishDrag(ev, true));
}

function bindSheetsAndToast() {
  wireSheetGestures(els.sessionSheet);
  wireSheetGestures(els.fileSheet);
  els.sessionSheetClose.addEventListener("click", () => closeSheet(els.sessionSheet));
  els.fileSheetClose.addEventListener("click", () => closeSheet(els.fileSheet));
  document.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape") return;
    if (els.fileSheet.classList.contains("open")) closeSheet(els.fileSheet);
    else if (els.sessionSheet.classList.contains("open")) closeSheet(els.sessionSheet);
  });
  document.addEventListener("visibilitychange", onToastVisibilityChange);
}
`;
