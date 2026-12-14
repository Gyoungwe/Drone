export const MOBILE_WEB_CHAT_JS = `
function renderChat() {
  const feed = clearEl(els.chatFeed);
  const detail = state.activeSession;
  if (!detail) {
    feed.append(el("div", { className: "empty-card", text: "请选择或新建一个科研对话" }));
    els.btnAbort.hidden = true;
    return;
  }
  els.btnAbort.hidden = !(detail.meta && detail.meta.running && state.accessMode === "collaborate");
  for (const msg of detail.messages || []) {
    const wrap = el("div", { className: "msg " + (msg.role || "assistant") });
    if (msg.processSteps && msg.processSteps.length) {
      const det = el("details", { className: "trace" });
      det.append(el("summary", { text: "思考与工具 (" + msg.processSteps.length + ")" }));
      for (const step of msg.processSteps) {
        det.append(el("div", { className: "trace-item", text: "[" + step.kind + "] " + step.label }));
      }
      wrap.append(det);
    }
    wrap.append(el("div", { className: "msg-body", text: msg.content || "" }));
    feed.append(wrap);
  }
  if (state.toolStages.length) {
    const live = el("details", { className: "trace" });
    live.append(el("summary", { text: "实时步骤 (" + state.toolStages.length + ")" }));
    for (const st of state.toolStages) {
      live.append(el("div", { className: "trace-item", text: st.stage + " · " + st.phase }));
    }
    feed.append(live);
  }
  feed.scrollTop = feed.scrollHeight;
}

function renderChatAlerts() {
  const box = clearEl(els.chatAlerts);
  const canEdit = state.accessMode === "collaborate";
  for (const req of state.pendingPermissions.values()) {
    const card = el("div", { className: "alert-card" });
    card.append(
      el("div", { className: "card-title", text: "权限审批 · " + (req.action || "") }),
      el("div", { className: "card-sub mono", text: req.subject || "" }),
    );
    const row = el("div", { className: "btn-row" });
    for (const [dec, label, cls] of [["once", "仅本次允许", "btn-primary"], ["session", "本会话允许", ""], ["deny", "拒绝", "btn-danger"]]) {
      const b = el("button", { className: "btn " + cls, text: label });
      b.disabled = !canEdit;
      b.addEventListener("click", async () => {
        try {
          await rpc("ops.approveAction", [req.requestId, dec]);
          state.pendingPermissions.delete(req.requestId);
          renderChatAlerts();
        } catch (err) { showToast(err.message || "审批失败"); }
      });
      row.append(b);
    }
    card.append(row);
    box.append(card);
  }
  for (const ask of state.pendingAsks.values()) {
    const card = el("div", { className: "alert-card" });
    card.append(el("div", { className: "card-title", text: ask.title || "需要你的选择" }));
    for (const q of ask.questions || []) {
      card.append(el("div", { className: "card-body", text: q.prompt || "" }));
      const stack = el("div", { className: "btn-stack" });
      for (const opt of q.options || []) {
        const b = el("button", { className: "btn btn-full", text: opt });
        b.disabled = !canEdit;
        b.addEventListener("click", async () => {
          try {
            const answers = {};
            answers[q.id] = opt;
            await rpc("sessions.respondAsk", [ask.requestId, answers]);
            state.pendingAsks.delete(ask.requestId);
            renderChatAlerts();
          } catch (err) { showToast(err.message || "提交回答失败"); }
        });
        stack.append(b);
      }
      card.append(stack);
    }
    box.append(card);
  }
}

function renderSessionDrawer() {
  const body = clearEl(els.sessionSheetBody);
  const list = el("div", { className: "list" });
  for (const s of state.sessions) {
    const row = el("button", { className: "list-row" + (s.id === state.activeSessionId ? " active" : "") });
    row.append(
      el("span", { text: s.title || "未命名对话" }),
      el("span", { className: "card-sub", text: s.running ? "运行中" : (s.messageCount || 0) + " 条" }),
    );
    row.addEventListener("click", async () => {
      els.sessionSheet.classList.remove("open");
      await selectSession(s.id);
    });
    list.append(row);
  }
  body.append(list);
}

async function sendChatMessage() {
  const text = els.chatInput.value.trim();
  if (!text || state.accessMode !== "collaborate") return;
  if (!state.activeSessionId) {
    const created = await rpc("sessions.create", [{ title: text.slice(0, 24) }]);
    if (created && created.id) await selectSession(created.id);
  }
  if (!state.activeSessionId) return;
  els.chatInput.value = "";
  const opts = state.selectedModel ? { modelRef: state.selectedModel } : undefined;
  try {
    await rpc("sessions.send", [state.activeSessionId, text, null, opts]);
    await selectSession(state.activeSessionId);
  } catch (err) {
    showToast(err.message || "发送失败");
  }
}
`;
