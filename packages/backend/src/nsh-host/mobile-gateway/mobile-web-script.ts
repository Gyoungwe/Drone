import { MOBILE_WEB_BREAK_UI_JS } from "./mobile-web-break-ui";
import { MOBILE_WEB_CHAT_JS } from "./mobile-web-chat";
import { MOBILE_WEB_FILES_JS } from "./mobile-web-files";
import { MOBILE_WEB_PREVIEW_JS } from "./mobile-web-preview";
import { MOBILE_WEB_VIEWS_JS } from "./mobile-web-views";

const MOBILE_WEB_CORE_JS = String.raw`
(() => {
  const state = {
    accessMode: "readonly", paired: false, tab: "chat",
    sessions: [], activeSessionId: "", activeSession: null,
    models: [], selectedModel: "", projects: [], activeProjectCwd: "",
    knowledgeTree: [], activeNote: null, proposals: [], memoryProposals: [],
    knowledgeNotesExpanded: true, expandedKnowledgeFolders: new Set(), showHiddenKnowledge: false,
    papers: [], activePaper: null, literatureQuery: "",
    sse: null, pendingPermissions: new Map(), pendingAsks: new Map(), askDrafts: new Map(), toolStages: [],
    fileBrowser: { cwd: "", subPath: "", entries: [], showHidden: false, loading: false },
    limits: { sessions: 80, files: 80, papers: 80 },
    breakUiMode: null,
  };
  const $ = (id) => document.getElementById(id);
  const els = {
    pairScreen: $("pair-screen"), appScreen: $("app-screen"), pairForm: $("pair-form"),
    pairCode: $("pair-code"), pairDevice: $("pair-device"), pairError: $("pair-error"), pairSubmit: $("pair-submit"),
    sessionTitle: $("session-title"), modeBadge: $("mode-badge"),
    btnSessions: $("btn-sessions"), btnNewChat: $("btn-new-chat"),
    chatFeed: $("chat-feed"), chatAlerts: $("chat-alerts"), modelSelect: $("model-select"),
    chatInput: $("chat-input"), btnSend: $("btn-send"), btnAbort: $("btn-abort"), readonlyHint: $("readonly-hint"),
    viewChat: $("view-chat"), viewProjects: $("view-projects"), viewKnowledge: $("view-knowledge"), viewLiterature: $("view-literature"),
    sessionSheet: $("session-sheet"), sessionSheetBody: $("session-sheet-body"), sessionSheetClose: $("session-sheet-close"),
    fileSheet: $("file-sheet"), fileSheetTitle: $("file-sheet-title"), fileSheetMeta: $("file-sheet-meta"),
    fileSheetDownload: $("file-sheet-download"), fileSheetBody: $("file-sheet-body"), fileSheetClose: $("file-sheet-close"),
    toast: $("toast"),
  };

  function el(tag, opts) {
    const node = document.createElement(tag);
    if (opts && opts.className) node.className = opts.className;
    if (opts && opts.text !== undefined) node.textContent = String(opts.text);
    if (opts && opts.type) node.type = opts.type;
    if (opts && opts.placeholder) node.placeholder = opts.placeholder;
    return node;
  }
  function clearEl(node) { while (node.firstChild) node.removeChild(node.firstChild); return node; }
  const INT_FMT = typeof Intl !== "undefined" && Intl.NumberFormat ? new Intl.NumberFormat("zh-CN") : null;
  function cleanTitle(v, fallback) {
    const t = String(v == null ? "" : v).replace(/\s+/g, " ").trim();
    return t || fallback;
  }
  function formatCount(n) {
    const v = typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    return INT_FMT ? INT_FMT.format(v) : String(v);
  }
  function middleTruncateFileName(rawName, maxLen) {
    const name = String(rawName || "").trim();
    const limit = maxLen || 34;
    const chars = Array.from(name);
    if (chars.length <= limit) return name;
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 && name.length - dot <= 8 ? name.slice(dot) : "";
    const stemChars = Array.from(ext ? name.slice(0, dot) : name);
    const tailBudget = Math.max(8, Math.floor((limit - ext.length - 1) * 0.45));
    const headBudget = Math.max(8, limit - ext.length - 1 - tailBudget);
    if (headBudget + tailBudget >= stemChars.length) return name;
    return stemChars.slice(0, headBudget).join("") + "…" + stemChars.slice(-tailBudget).join("") + ext;
  }
  function basename(p) { if (!p) return "工作区"; const parts = String(p).replace(/\/+$/, "").split("/"); return cleanTitle(parts[parts.length - 1], "工作区"); }
  function formatBytes(n) {
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return "";
    if (n < 1024) return Math.round(n) + " B";
    if (n < 1048576) return (n / 1024).toFixed(1) + " KB";
    if (n < 1073741824) return (n / 1048576).toFixed(1) + " MB";
    return (n / 1073741824).toFixed(2) + " GB";
  }

  let toastTimer = null;
  let toastRemainingMs = 0;
  let toastStartedAt = 0;
  function clearToastTimer() {
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
  }
  function armToastTimer(ms) {
    clearToastTimer();
    toastRemainingMs = ms;
    toastStartedAt = Date.now();
    toastTimer = setTimeout(() => {
      toastRemainingMs = 0;
      els.toast.classList.remove("show");
    }, ms);
  }
  function showToast(msg) {
    els.toast.textContent = String(msg || "");
    els.toast.classList.add("show");
    if (document.hidden) {
      clearToastTimer();
      toastRemainingMs = 2600;
    } else {
      armToastTimer(2600);
    }
  }

  function mockBreakUiRpc(method, args) {
    const fx = buildBreakUiFixtures(state.breakUiMode);
    const a0 = Array.isArray(args) ? args[0] : undefined;
    if (method === "sessions.list") return fx.sessions;
    if (method === "sessions.get") return fx.sessionDetails[a0] || (fx.sessions[0] ? { meta: fx.sessions[0], messages: [], pendingPermissions: [], pendingAsks: [] } : null);
    if (method === "settings.listModels") return fx.models;
    if (method === "ops.listProjects") return fx.projects;
    if (method === "workspace.listFiles") return fx.files;
    if (method === "knowledge.tree") return fx.knowledgeTree;
    if (method === "knowledge.read") return fx.notes[a0] || { title: basename(a0), path: a0, content: "# 预览\n\n" + String(a0 || "") };
    if (method === "knowledge.listProposals") return fx.proposals;
    if (method === "memory.listProposals") return fx.memoryProposals;
    if (method === "literature.list") return fx.papers;
    if (method === "literature.inspect") return fx.papers.find((p) => p.id === a0) || fx.papers[0] || null;
    return [];
  }

  async function rpc(method, args) {
    if (state.breakUiMode) return mockBreakUiRpc(method, args);
    const res = await fetch("/api/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method, args: Array.isArray(args) ? args : [] }),
    });
    const payload = await res.json().catch(() => ({ ok: false, error: "响应解析失败" }));
    if (res.status === 401) { enterPairMode("登录已失效，请重新配对"); throw new Error("未认证"); }
    if (!res.ok || !payload.ok) throw new Error(payload.error || ("请求失败 (" + res.status + ")"));
    return payload.data;
  }

  function updateModeUI() {
    const isCollab = state.accessMode === "collaborate";
    els.modeBadge.textContent = isCollab ? "协作" : "只读";
    els.modeBadge.className = "mode-badge " + (isCollab ? "collab" : "readonly");
    els.chatInput.disabled = !isCollab;
    els.btnSend.disabled = !isCollab;
    els.btnNewChat.disabled = !isCollab;
    els.readonlyHint.hidden = isCollab;
  }

  function enterPairMode(message) {
    state.paired = false;
    if (state.sse) { state.sse.close(); state.sse = null; }
    els.appScreen.hidden = true;
    els.pairScreen.hidden = false;
    els.pairError.textContent = message || "";
  }

  async function enterAppMode() {
    state.paired = true;
    els.pairScreen.hidden = true;
    els.appScreen.hidden = false;
    updateModeUI();
    connectEvents();
    await Promise.all([refreshSessions(), loadModels(), loadProjects(), loadKnowledgeData(), loadPapers()]);
  }

  async function submitPair(code, deviceName) {
    els.pairError.textContent = "";
    els.pairSubmit.disabled = true;
    try {
      const res = await fetch("/api/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: String(code || "").trim(), deviceName: String(deviceName || "").trim() }),
      });
      const data = await res.json().catch(() => ({ ok: false, error: "配对失败" }));
      if (!res.ok || !data.ok) { els.pairError.textContent = data.error || ("配对失败 (" + res.status + ")"); return; }
      state.accessMode = data.accessMode || "readonly";
      if (window.history && window.history.replaceState) window.history.replaceState({}, "", "/");
      await enterAppMode();
    } catch {
      els.pairError.textContent = "网络连接失败，请检查 EasyTier 地址";
    } finally {
      els.pairSubmit.disabled = false;
    }
  }

  function connectEvents() {
    if (state.sse) state.sse.close();
    const es = new EventSource("/api/events");
    state.sse = es;
    es.onmessage = (ev) => { try { handleEvent(JSON.parse(ev.data)); } catch {} };
  }

  function handleEvent(event) {
    if (!event || typeof event !== "object") return;
    if (event.type === "access_mode" && event.mode) {
      state.accessMode = event.mode;
      updateModeUI(); renderChat(); renderChatAlerts(); renderProjectsView(); renderKnowledgeView(); renderLiteratureView();
      return;
    }
    if (event.type === "stream_delta" && event.sessionId === state.activeSessionId && state.activeSession) {
      const msgs = state.activeSession.messages;
      let target = msgs.find((m) => m.id === event.messageId);
      if (!target) { target = { id: event.messageId, role: "assistant", content: "", createdAt: Date.now() }; msgs.push(target); }
      target.content = (target.content || "") + (event.delta || "");
      state.activeSession.meta.running = !event.done;
      renderChat();
      return;
    }
    if (event.type === "tool_stage" && event.sessionId === state.activeSessionId) {
      state.toolStages.push(event); if (state.toolStages.length > 20) state.toolStages.shift(); renderChat(); return;
    }
    if (event.type === "permission_request" && event.request) { state.pendingPermissions.set(event.request.requestId, event.request); renderChatAlerts(); renderKnowledgeView(); return; }
    if (event.type === "permission_resolved" && event.requestId) { state.pendingPermissions.delete(event.requestId); renderChatAlerts(); renderKnowledgeView(); return; }
    if (event.type === "ask_request" && event.request) { state.pendingAsks.set(event.request.requestId, event.request); renderChatAlerts(); return; }
    if (event.type === "ask_resolved" && event.requestId) { state.pendingAsks.delete(event.requestId); state.askDrafts.delete(event.requestId); renderChatAlerts(); return; }
    if (event.type === "session_update") void refreshSessions();
  }

  async function refreshSessions() {
    try {
      const list = await rpc("sessions.list", []);
      state.sessions = Array.isArray(list) ? list : [];
      if (!state.activeSessionId && state.sessions.length) await selectSession(state.sessions[0].id);
      else if (state.activeSessionId) renderSessionDrawer();
    } catch {}
  }

  async function selectSession(sessionId) {
    try {
      const detail = await rpc("sessions.get", [sessionId]);
      state.activeSessionId = sessionId; state.activeSession = detail; state.toolStages = [];
      state.pendingPermissions.clear(); state.pendingAsks.clear(); state.askDrafts.clear();
      for (const p of detail.pendingPermissions || (detail.pendingPermission ? [detail.pendingPermission] : [])) state.pendingPermissions.set(p.requestId, p);
      for (const a of detail.pendingAsks || (detail.pendingAsk ? [detail.pendingAsk] : [])) state.pendingAsks.set(a.requestId, a);
      const fullTitle = cleanTitle(detail && detail.meta && detail.meta.title, "对话");
      els.sessionTitle.textContent = fullTitle;
      els.sessionTitle.setAttribute("title", fullTitle);
      renderChat(); renderChatAlerts(); renderSessionDrawer(); renderKnowledgeView();
    } catch (err) { showToast(err.message || "加载会话失败"); }
  }

  async function loadModels() {
    try {
      const models = await rpc("settings.listModels", []);
      state.models = Array.isArray(models) ? models : [];
      clearEl(els.modelSelect); els.modelSelect.append(el("option", { text: "默认模型" }));
      for (const m of state.models) {
        const opt = el("option", { text: m.label || m.id });
        opt.value = m.provider ? (m.provider + "/" + m.id) : m.id;
        els.modelSelect.append(opt);
      }
    } catch {}
  }

  async function loadProjects() {
    try {
      const res = await rpc("ops.listProjects", []);
      state.projects = Array.isArray(res) ? res : [];
      if (state.projects.length && !state.activeProjectCwd) {
        await selectProjectWorkspace(state.projects[0].cwd, "");
      } else {
        renderProjectsView();
      }
    } catch {}
  }

  async function loadKnowledgeData() {
    try {
      const [tree, kp, mp] = await Promise.all([
        rpc("knowledge.tree", []).catch(() => []),
        rpc("knowledge.listProposals", []).catch(() => []),
        rpc("memory.listProposals", []).catch(() => []),
      ]);
      state.knowledgeTree = Array.isArray(tree) ? tree : [];
      state.proposals = Array.isArray(kp) ? kp : [];
      state.memoryProposals = Array.isArray(mp) ? mp : [];
      renderKnowledgeView();
    } catch {}
  }

  async function loadPapers() {
    try { const res = await rpc("literature.list", []); state.papers = Array.isArray(res) ? res : []; renderLiteratureView(); } catch {}
  }

  function switchTab(next) {
    state.tab = next;
    els.viewChat.hidden = next !== "chat";
    els.viewProjects.hidden = next !== "projects";
    els.viewKnowledge.hidden = next !== "knowledge";
    els.viewLiterature.hidden = next !== "literature";
    for (const btn of document.querySelectorAll(".tab-btn")) btn.classList.toggle("active", btn.getAttribute("data-tab") === next);
  }

  function bindEvents() {
    els.pairForm.addEventListener("submit", (e) => { e.preventDefault(); void submitPair(els.pairCode.value, els.pairDevice.value); });
    els.btnSessions.addEventListener("click", () => { renderSessionDrawer(); els.sessionSheet.classList.add("open"); });
    const closeSheet = (sheetEl) => {
      if (!sheetEl) return;
      const panel = sheetEl.querySelector && sheetEl.querySelector(".sheet-panel");
      if (panel) {
        panel.removeAttribute("data-dragging");
        panel.style.transform = "";
      }
      sheetEl.classList.remove("open");
    };
    const wireSheetGestures = (sheetEl) => {
      if (!sheetEl) return;
      sheetEl.addEventListener("click", (ev) => {
        if (ev.target === sheetEl) closeSheet(sheetEl);
      });
      const panel = sheetEl.querySelector && sheetEl.querySelector(".sheet-panel");
      const handle = sheetEl.querySelector && sheetEl.querySelector(".sheet-grabber");
      if (!panel || !handle) return;
      let activePointerId = null;
      let startY = 0;
      let startTime = 0;
      let lastDy = 0;
      handle.addEventListener("pointerdown", (ev) => {
        if (activePointerId !== null) return; // Multi-touch protection
        activePointerId = ev.pointerId;
        startY = ev.clientY;
        startTime = Date.now();
        lastDy = 0;
        panel.setAttribute("data-dragging", "true");
        if (handle.setPointerCapture) { try { handle.setPointerCapture(ev.pointerId); } catch {} }
      });
      handle.addEventListener("pointermove", (ev) => {
        if (ev.pointerId !== activePointerId) return;
        const rawDy = ev.clientY - startY;
        // Upward boundary damping (friction instead of hard stop); direct transform (zero CSS var recalc storm)
        lastDy = rawDy < 0 ? rawDy * 0.18 : rawDy;
        panel.style.transform = "translateY(" + lastDy.toFixed(1) + "px)";
      });
      const finishDrag = (ev, cancelled) => {
        if (ev.pointerId !== activePointerId) return;
        activePointerId = null;
        panel.removeAttribute("data-dragging");
        panel.style.transform = "";
        if (cancelled) return;
        const elapsed = Math.max(1, Date.now() - startTime);
        const velocity = lastDy / elapsed;
        if (lastDy > 96 || (lastDy > 18 && velocity > 0.11)) {
          closeSheet(sheetEl);
        }
      };
      handle.addEventListener("pointerup", (ev) => finishDrag(ev, false));
      handle.addEventListener("pointercancel", (ev) => finishDrag(ev, true));
    };
    wireSheetGestures(els.sessionSheet);
    wireSheetGestures(els.fileSheet);
    if (document.addEventListener) {
      document.addEventListener("keydown", (ev) => {
        if (ev.key !== "Escape") return;
        if (els.fileSheet.classList.contains("open")) closeSheet(els.fileSheet);
        else if (els.sessionSheet.classList.contains("open")) closeSheet(els.sessionSheet);
      });
      document.addEventListener("visibilitychange", () => {
        if (!els.toast.classList.contains("show")) return;
        if (document.hidden) {
          const elapsed = Date.now() - toastStartedAt;
          toastRemainingMs = Math.max(400, toastRemainingMs - elapsed);
          clearToastTimer();
        } else if (toastRemainingMs > 0) {
          armToastTimer(toastRemainingMs);
        }
      });
    }
    els.sessionSheetClose.addEventListener("click", () => closeSheet(els.sessionSheet));
    els.fileSheetClose.addEventListener("click", () => closeSheet(els.fileSheet));
    els.btnNewChat.addEventListener("click", async () => {
      try {
        const cwd = state.activeSession && state.activeSession.meta ? state.activeSession.meta.cwd : undefined;
        const created = await rpc("sessions.create", [cwd ? { cwd } : {}]);
        await refreshSessions();
        if (created && created.id) await selectSession(created.id);
      } catch (err) { showToast(err.message || "新建会话失败"); }
    });
    els.modelSelect.addEventListener("change", () => { state.selectedModel = els.modelSelect.value; });
    els.btnSend.addEventListener("click", () => void sendChatMessage());
    els.chatInput.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== "Enter" || e.shiftKey) return;
      e.preventDefault();
      void sendChatMessage();
    });
    els.btnAbort.addEventListener("click", async () => {
      if (!state.activeSessionId) return;
      try { await rpc("sessions.abort", [state.activeSessionId]); } catch (err) { showToast(err.message || "停止失败"); }
    });
    for (const btn of document.querySelectorAll(".tab-btn")) btn.addEventListener("click", () => switchTab(btn.getAttribute("data-tab") || "chat"));
  }

  async function applyBreakUiMode(nextMode) {
    state.breakUiMode = nextMode;
    state.accessMode = "collaborate";
    state.activeSessionId = "";
    state.activeSession = null;
    state.activeProjectCwd = "";
    state.activeNote = null;
    state.activePaper = null;
    state.limits = { sessions: 80, files: 80, papers: 80 };
    try {
      if (window.history && window.history.replaceState) {
        const u = new URL(window.location.href);
        u.searchParams.set("data", nextMode);
        window.history.replaceState({}, "", u.pathname + u.search);
      }
    } catch {}
    mountBreakUiToggle(nextMode, (m) => { void applyBreakUiMode(m); });
    state.paired = true;
    els.pairScreen.hidden = true;
    els.appScreen.hidden = false;
    updateModeUI();
    await Promise.all([refreshSessions(), loadModels(), loadProjects(), loadKnowledgeData(), loadPapers()]);
    if (!state.sessions.length) {
      els.sessionTitle.textContent = "对话";
      renderChat();
      renderChatAlerts();
      renderSessionDrawer();
    }
  }

  async function bootstrap() {
    bindEvents();
    const breakMode = resolveBreakUiMode();
    if (breakMode) {
      await applyBreakUiMode(breakMode);
      return;
    }
    const params = new URLSearchParams(window.location.search);
    const codeParam = (params.get("code") || "").replace(/\D/g, "").slice(0, 6);
    if (codeParam) els.pairCode.value = codeParam;
    try {
      const res = await fetch("/api/health");
      const health = await res.json();
      state.accessMode = health.accessMode || "readonly";
      if (health.paired) { await enterAppMode(); return; }
    } catch {}
    enterPairMode("");
    if (codeParam.length === 6) void submitPair(codeParam, els.pairDevice.value || "iPhone 16 Pro");
  }

  __BREAK_UI_PLACEHOLDER__
  __PREVIEW_PLACEHOLDER__
  __CHAT_PLACEHOLDER__
  __VIEWS_PLACEHOLDER__
  __FILES_PLACEHOLDER__
  void bootstrap();
})();
`;

export function buildMobileWebScript(): string {
	return MOBILE_WEB_CORE_JS.replace("__BREAK_UI_PLACEHOLDER__", () => MOBILE_WEB_BREAK_UI_JS)
		.replace("__PREVIEW_PLACEHOLDER__", () => MOBILE_WEB_PREVIEW_JS)
		.replace("__CHAT_PLACEHOLDER__", () => MOBILE_WEB_CHAT_JS)
		.replace("__VIEWS_PLACEHOLDER__", () => MOBILE_WEB_VIEWS_JS)
		.replace("__FILES_PLACEHOLDER__", () => MOBILE_WEB_FILES_JS);
}
