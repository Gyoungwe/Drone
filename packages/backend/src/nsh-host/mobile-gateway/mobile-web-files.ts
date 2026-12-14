export const MOBILE_WEB_FILES_JS = `
async function openFileDrawer(cwd) {
  const targetCwd = cwd || (state.activeSession && state.activeSession.meta && state.activeSession.meta.cwd) || (state.projects[0] && state.projects[0].cwd);
  if (!targetCwd) {
    showToast("请先选择一个项目或会话");
    return;
  }
  state.fileDrawer = { open: true, cwd: targetCwd, subPath: "", entries: [], readingPath: "", readingContent: "", showHidden: false };
  els.fileSheet.classList.add("open");
  await loadFileEntries("");
}

async function loadFileEntries(subPath) {
  state.fileDrawer.subPath = subPath;
  state.fileDrawer.readingPath = "";
  state.fileDrawer.readingContent = "";
  renderFileDrawer();
  try {
    const args = subPath ? [state.fileDrawer.cwd, subPath] : [state.fileDrawer.cwd];
    const entries = await rpc("workspace.listFiles", args);
    state.fileDrawer.entries = Array.isArray(entries) ? entries : [];
    renderFileDrawer();
  } catch (err) {
    showToast(err.message || "读取目录失败");
  }
}

async function openRemoteFile(entry) {
  try {
    const rawPath = String((entry && (entry.path || entry.name)) || "");
    const baseCwd = String(state.fileDrawer.cwd || "").replace(/\\/+$/, "");
    const targetPath = rawPath.startsWith("/") ? rawPath : (baseCwd ? baseCwd + "/" + rawPath.replace(/^\\/+/, "") : rawPath);
    const res = await rpc("workspace.readFile", [targetPath]);
    const text = typeof res === "string" ? res : (res && typeof res.content === "string" ? res.content : JSON.stringify(res, null, 2));
    state.fileDrawer.readingPath = entry.name || entry.path;
    state.fileDrawer.readingContent = text;
    renderFileDrawer();
  } catch (err) {
    showToast(err.message || "读取文件失败");
  }
}

function renderFileDrawer() {
  const body = clearEl(els.fileSheetBody);
  const crumb = el("div", { className: "crumb-row" });
  const rootBtn = el("button", { className: "crumb-btn", text: basename(state.fileDrawer.cwd) });
  rootBtn.addEventListener("click", () => loadFileEntries(""));
  crumb.append(rootBtn);
  const parts = state.fileDrawer.subPath ? state.fileDrawer.subPath.split("/").filter(Boolean) : [];
  parts.forEach((seg, idx) => {
    crumb.append(el("span", { className: "crumb-sep", text: "/" }));
    const btn = el("button", { className: "crumb-btn", text: seg });
    const nextSub = parts.slice(0, idx + 1).join("/");
    btn.addEventListener("click", () => loadFileEntries(nextSub));
    crumb.append(btn);
  });
  body.append(crumb);

  if (state.fileDrawer.readingPath) {
    const back = el("button", { className: "btn btn-full", text: "← 返回列表" });
    back.addEventListener("click", () => {
      state.fileDrawer.readingPath = "";
      state.fileDrawer.readingContent = "";
      renderFileDrawer();
    });
    body.append(
      back,
      el("div", { className: "section-label mono", text: state.fileDrawer.readingPath }),
      el("pre", { className: "note-body mono", text: state.fileDrawer.readingContent }),
    );
    body.scrollTop = 0;
    return;
  }

  const allEntries = state.fileDrawer.entries || [];
  const hiddenCount = allEntries.filter((entry) => entry && typeof entry.name === "string" && entry.name.startsWith(".")).length;
  const visibleEntries = state.fileDrawer.showHidden
    ? allEntries
    : allEntries.filter((entry) => !(entry && typeof entry.name === "string" && entry.name.startsWith(".")));

  if (!visibleEntries.length) {
    body.append(el("div", { className: "empty-card", text: hiddenCount > 0 ? "当前目录仅含隐藏文件" : "目录为空" }));
  } else {
    const list = el("div", { className: "list" });
    for (const entry of visibleEntries) {
      const isDir = entry.kind === "dir";
      const row = el("button", { className: "list-row" });
      const main = el("span", { className: "list-row-main" });
      main.append(
        el("span", { className: "list-row-icon", text: isDir ? "▸" : "·" }),
        el("span", { className: "list-row-label", text: entry.name }),
      );
      const meta = el("span", { className: "list-row-meta" });
      meta.append(
        el("span", { className: "mono", text: isDir ? "目录" : formatBytes(entry.size) }),
        el("span", { className: "list-row-chevron", text: "›" }),
      );
      row.append(main, meta);
      row.addEventListener("click", () => {
        if (isDir) {
          const nextSub = state.fileDrawer.subPath ? state.fileDrawer.subPath + "/" + entry.name : entry.name;
          loadFileEntries(nextSub);
        } else {
          openRemoteFile(entry);
        }
      });
      list.append(row);
    }
    body.append(list);
  }

  if (hiddenCount > 0) {
    const toggle = el("button", {
      className: "list-toggle-btn",
      text: state.fileDrawer.showHidden
        ? "隐藏 . 开头文件"
        : "显示隐藏文件 (" + hiddenCount + ")",
    });
    toggle.addEventListener("click", () => {
      state.fileDrawer.showHidden = !state.fileDrawer.showHidden;
      renderFileDrawer();
    });
    body.append(toggle);
  }
  body.scrollTop = 0;
}
`;
