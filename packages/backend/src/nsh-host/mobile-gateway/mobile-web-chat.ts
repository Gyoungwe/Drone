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

function isMultiSelectQuestion(q) {
  return Boolean(q && (q.multiSelect || q.multiple));
}

function needsExplicitAskSubmit(ask) {
  const qs = Array.isArray(ask && ask.questions) ? ask.questions : [];
  return qs.length > 1 || qs.some(isMultiSelectQuestion);
}

function getAskDraft(requestId) {
  let draft = state.askDrafts.get(requestId);
  if (!draft) {
    draft = {};
    state.askDrafts.set(requestId, draft);
  }
  return draft;
}

function toggleAskOption(ask, q, opt) {
  const draft = getAskDraft(ask.requestId);
  const current = Array.isArray(draft[q.id]) ? draft[q.id].slice() : [];
  if (isMultiSelectQuestion(q)) {
    const idx = current.indexOf(opt);
    if (idx >= 0) current.splice(idx, 1);
    else current.push(opt);
    draft[q.id] = current;
  } else {
    draft[q.id] = [opt];
  }
  renderChatAlerts();
}

async function submitAskAnswers(ask, answers) {
  try {
    await rpc("sessions.respondAsk", [ask.requestId, answers]);
    state.pendingAsks.delete(ask.requestId);
    state.askDrafts.delete(ask.requestId);
    renderChatAlerts();
  } catch (err) {
    showToast(err.message || "提交回答失败");
  }
}

function renderAskCard(ask, canEdit) {
  const card = el("div", { className: "alert-card" });
  card.append(el("div", { className: "card-title", text: ask.title || "需要你的选择" }));
  const questions = Array.isArray(ask.questions) ? ask.questions : [];
  const batchMode = needsExplicitAskSubmit(ask);
  const draft = batchMode ? getAskDraft(ask.requestId) : null;
  for (const q of questions) {
    const multi = isMultiSelectQuestion(q);
    const label = (q.prompt || "") + (multi ? "（可多选）" : "");
    card.append(el("div", { className: "card-body", text: label }));
    const stack = el("div", { className: "btn-stack" });
    const picked = draft && Array.isArray(draft[q.id]) ? draft[q.id] : [];
    for (const opt of q.options || []) {
      const selected = batchMode && picked.includes(opt);
      const b = el("button", { className: "btn btn-full ask-opt" + (selected ? " selected" : ""), text: opt });
      b.disabled = !canEdit;
      if (batchMode) b.setAttribute("aria-pressed", selected ? "true" : "false");
      b.addEventListener("click", () => {
        if (batchMode) {
          toggleAskOption(ask, q, opt);
        } else {
          const answers = {};
          answers[q.id] = opt;
          void submitAskAnswers(ask, answers);
        }
      });
      stack.append(b);
    }
    card.append(stack);
  }
  if (batchMode) {
    const total = questions.length;
    const answered = questions.filter((q) => Array.isArray(draft[q.id]) && draft[q.id].length > 0).length;
    const submitBtn = el("button", {
      className: "btn btn-primary btn-full ask-submit",
      text: "提交回答 (" + answered + "/" + total + ")",
    });
    submitBtn.disabled = !canEdit || answered < total;
    submitBtn.addEventListener("click", () => {
      const answers = {};
      for (const q of questions) {
        const vals = Array.isArray(draft[q.id]) ? draft[q.id] : [];
        answers[q.id] = isMultiSelectQuestion(q) ? vals.slice() : (vals[0] || "");
      }
      void submitAskAnswers(ask, answers);
    });
    card.append(submitBtn);
  }
  return card;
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
    box.append(renderAskCard(ask, canEdit));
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
