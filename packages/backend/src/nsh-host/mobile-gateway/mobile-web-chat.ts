export const MOBILE_WEB_CHAT_JS = String.raw`
const CHAT_PATH_EXT_RE = /\.(?:md|markdown|txt|log|csv|tsv|xlsx?|docx|pptx|html?|svg|ipynb|pdf|png|jpe?g|gif|webp|avif|ts|tsx|js|jsx|py|r|json|ya?ml|toml|css|go|rs|java|sh|cpp|c|sql|xml)$/i;
const CHAT_PATH_GLOB_RE = /[*?{}]/;
const CHAT_PATH_TOKEN_RE = /(?:^|[\s"'\x60（【：:(\[，、,;；])((?:file:\/\/(?:localhost)?\/|\/|\.\/|~\/)?[\p{L}\p{N}_+\-@%&=][\p{L}\p{N}._+\-()\[\]@%&=#]*(?:\/[\p{L}\p{N}._+\-()\[\]@%&=#]+)*\.[A-Za-z0-9]{1,8}[)\]]*)(?=$|[\s}"'\x60（）【】。，、,;；!?！？])/gu;

function trimUnbalancedClosers(candidate) {
  let out = candidate;
  for (const [open, close] of [["(", ")"], ["[", "]"]]) {
    while (out.endsWith(close) && out.split(close).length > out.split(open).length) out = out.slice(0, -1);
  }
  return out;
}

function extractHostFilePaths(text) {
  const src = String(text || "");
  if (!src) return [];
  const found = [];
  const seen = new Set();
  let m;
  CHAT_PATH_TOKEN_RE.lastIndex = 0;
  while ((m = CHAT_PATH_TOKEN_RE.exec(src)) !== null) {
    const candidate = trimUnbalancedClosers(m[1]);
    if (!candidate || candidate.startsWith("//") || /^https?:/i.test(candidate)) continue;
    if (CHAT_PATH_GLOB_RE.test(candidate)) continue;
    if (candidate.split("/").includes("..")) continue;
    if (!CHAT_PATH_EXT_RE.test(candidate)) continue;
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    found.push(candidate);
    if (found.length >= 8) break;
  }
  return found;
}

const INLINE_IMG_EXT_RE = /\.(?:png|jpe?g|webp|gif|avif)$/i;
const signedGalleryCache = new Map();

function collectMessageImages(msg) {
  const out = [];
  const seen = new Set();
  const pushImg = (item) => {
    if (!item || typeof item.path !== "string" || !item.path.trim()) return;
    if (seen.has(item.path)) return;
    seen.add(item.path);
    out.push(item);
  };
  for (const img of Array.isArray(msg && msg.images) ? msg.images : []) pushImg(img);
  for (const del of Array.isArray(msg && msg.deliverables) ? msg.deliverables : []) {
    if (del && typeof del.path === "string" && INLINE_IMG_EXT_RE.test(del.path)) {
      pushImg({ path: del.path, title: del.title, exists: del.exists, source: "deliver_files" });
    }
  }
  return out;
}

function hydrateGalleryThumb(imgEl, path, cwd) {
  const cacheKey = (cwd || "") + "\0" + path;
  const cached = signedGalleryCache.get(cacheKey);
  if (cached && isSafeAssetUrl(cached)) {
    imgEl.setAttribute("src", cached);
    return;
  }
  void rpc("mobile.signAsset", [{ path, projectCwd: cwd }])
    .then((asset) => {
      if (asset && isSafeAssetUrl(asset.url)) {
        signedGalleryCache.set(cacheKey, asset.url);
        imgEl.setAttribute("src", asset.url);
      } else {
        imgEl.classList.add("failed");
      }
    })
    .catch(() => {
      imgEl.classList.add("failed");
    });
}

function renderMessageGallery(images, sessionCwd) {
  const cols = images.length === 1 ? "cols-1" : images.length <= 4 ? "cols-2" : "cols-3";
  const grid = el("div", { className: "img-gallery " + cols });
  for (const item of images) {
    const label = cleanTitle(item.title, basename(item.path));
    if (item.exists === false) {
      const miss = el("div", { className: "img-tile missing" });
      miss.append(el("span", { className: "img-tile-cap", text: "文件已移动 · " + middleTruncateFileName(label, 20) }));
      grid.append(miss);
      continue;
    }
    const tile = el("button", { className: "img-tile", type: "button" });
    tile.setAttribute("title", label);
    const img = el("img");
    img.setAttribute("alt", label);
    img.setAttribute("loading", "lazy");
    img.setAttribute("decoding", "async");
    hydrateGalleryThumb(img, item.path, sessionCwd);
    tile.append(img, el("span", { className: "img-tile-cap", text: middleTruncateFileName(label, 18) }));
    tile.addEventListener("click", () => void openFilePreview(item.path, sessionCwd));
    grid.append(tile);
  }
  return grid;
}

function renderChat() {
  const feed = clearEl(els.chatFeed);
  const detail = state.activeSession;
  if (!detail) {
    feed.append(el("div", { className: "empty-card", text: "请选择或新建一个科研对话" }));
    els.btnAbort.hidden = true;
    return;
  }
  els.btnAbort.hidden = !(detail.meta && detail.meta.running && state.accessMode === "collaborate");
  const sessionCwd = detail.meta && detail.meta.cwd;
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
    const content = msg.content || "";
    wrap.append(el("div", { className: "msg-body", text: content }));
    const galleryImages = collectMessageImages(msg);
    if (galleryImages.length) wrap.append(renderMessageGallery(galleryImages, sessionCwd));
    const filePaths = extractHostFilePaths(content);
    if (filePaths.length) {
      const chips = el("div", { className: "file-chips" });
      for (const fp of filePaths) {
        const chip = el("button", { className: "file-chip", type: "button" });
        chip.setAttribute("title", fp);
        chip.append(
          el("span", { text: fileTypeBadge(fp, false) }),
          el("span", { className: "file-chip-name", text: middleTruncateFileName(basename(fp), 26) }),
        );
        chip.addEventListener("click", () => void openFilePreview(fp, sessionCwd));
        chips.append(chip);
      }
      wrap.append(chips);
    }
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

function renderPermissionCard(req, canEdit) {
  const card = el("div", { className: "alert-card" });
  const head = el("div", { className: "card-head" });
  head.append(
    el("div", { className: "card-title", text: "等你定 · " + cleanTitle(req.action, "权限审批") }),
    el("span", { className: "pill accent", text: "待审批" }),
  );
  card.append(head);
  const subject = String((req && req.subject) || "").trim();
  if (subject) card.append(el("div", { className: "card-sub mono", text: subject }));
  const row = el("div", { className: "btn-row" });
  for (const [dec, label, cls] of [["once", "允许一次", "btn-primary"], ["session", "本会话允许", ""], ["deny", "拒绝", "btn-danger"]]) {
    const b = el("button", { className: "btn btn-sm " + cls, text: label });
    b.disabled = !canEdit;
    b.addEventListener("click", async () => {
      try {
        await rpc("ops.approveAction", [req.requestId, dec]);
        state.pendingPermissions.delete(req.requestId);
        renderChatAlerts();
        renderKnowledgeView();
      } catch (err) { showToast(err.message || "审批失败"); }
    });
    row.append(b);
  }
  card.append(row);
  return card;
}

function renderChatAlerts() {
  const box = clearEl(els.chatAlerts);
  const canEdit = state.accessMode === "collaborate";
  for (const req of state.pendingPermissions.values()) {
    box.append(renderPermissionCard(req, canEdit));
  }
  for (const ask of state.pendingAsks.values()) {
    box.append(renderAskCard(ask, canEdit));
  }
}

function renderSessionDrawer() {
  const body = clearEl(els.sessionSheetBody);
  if (!state.sessions.length) {
    body.append(el("div", { className: "empty-card", text: "暂无科研会话" }));
    return;
  }
  const limit = (state.limits && state.limits.sessions) || 80;
  const shown = state.sessions.slice(0, limit);
  const list = el("div", { className: "list" });
  for (const s of shown) {
    const title = cleanTitle(s.title, "未命名对话");
    const row = el("button", { className: "list-row" + (s.id === state.activeSessionId ? " active" : "") });
    row.setAttribute("title", title);
    row.append(
      el("span", { className: "list-row-label", text: title }),
      el("span", { className: "list-row-meta", text: s.running ? "运行中" : formatCount(s.messageCount) + " 条" }),
    );
    row.addEventListener("click", async () => {
      els.sessionSheet.classList.remove("open");
      await selectSession(s.id);
    });
    list.append(row);
  }
  body.append(list);
  if (state.sessions.length > limit) {
    const more = el("button", {
      className: "list-toggle-btn",
      text: "显示更多会话（剩余 " + formatCount(state.sessions.length - limit) + " 项）",
    });
    more.addEventListener("click", () => {
      state.limits.sessions = limit + 100;
      renderSessionDrawer();
    });
    body.append(more);
  }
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
