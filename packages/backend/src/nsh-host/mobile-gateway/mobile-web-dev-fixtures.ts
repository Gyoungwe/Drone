import { MOBILE_WEB_BREAK_UI_JS } from "./mobile-web-break-ui";

/**
 * Stress-test datasets (`?data=demo|worst|empty|one|huge`) for layout review.
 * They ship in the page only when the host process opts in explicitly; the
 * default page carries a no-op stub and never contains fixture data.
 */
export const MOBILE_DEV_FIXTURES_ENV = "DRONE_MOBILE_DEV_FIXTURES";

export function isMobileDevFixturesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[MOBILE_DEV_FIXTURES_ENV] === "1";
}

export const MOBILE_WEB_DEV_FIXTURES_STUB_JS = "async function startDevFixtures() { return false; }";

const DEV_FIXTURES_RUNTIME_JS = String.raw`
const DEV_FIXTURE_MODES = [
  ["demo", "常规数据"], ["worst", "极端数据"], ["empty", "空数据"], ["one", "单条"], ["huge", "千行压测"],
];
const DEV_FIXTURE_CSS = [
  ".dev-fixture-toggle { position: fixed; left: 50%; bottom: calc(env(safe-area-inset-bottom, 0px) + 64px);",
  "  transform: translateX(-50%); z-index: 60; display: inline-flex; gap: 2px; padding: 3px; border-radius: 999px;",
  "  background: var(--surface-muted); border: 1px solid var(--line-strong); max-width: calc(100vw - 16px); overflow-x: auto; }",
  ".dev-fixture-seg { border: 0; background: transparent; color: var(--ink-muted); font: 500 11px/1 var(--font-sans);",
  "  padding: 6px 8px; border-radius: 999px; cursor: pointer; white-space: nowrap; flex-shrink: 0; }",
  ".dev-fixture-seg.active { background: var(--surface); color: var(--ink); font-weight: 600; }",
].join("\n");

function resolveDevFixtureMode() {
  const raw = new URLSearchParams(window.location.search || "").get("data");
  if (!raw) return null;
  return DEV_FIXTURE_MODES.some(([id]) => id === raw) ? raw : "demo";
}

function devFixtureRpc(fx, method, args) {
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

function mountDevFixtureToggle(activeMode) {
  if (!document.getElementById("dev-fixture-style")) {
    const style = document.createElement("style");
    style.id = "dev-fixture-style";
    style.textContent = DEV_FIXTURE_CSS;
    document.head.append(style);
  }
  let bar = document.getElementById("dev-fixture-toggle");
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "dev-fixture-toggle";
    bar.className = "dev-fixture-toggle";
    bar.setAttribute("role", "group");
    bar.setAttribute("aria-label", "切换测试数据集");
    document.body.append(bar);
  }
  clearEl(bar);
  for (const [id, label] of DEV_FIXTURE_MODES) {
    const btn = el("button", { className: "dev-fixture-seg" + (id === activeMode ? " active" : ""), text: label, type: "button" });
    btn.setAttribute("aria-pressed", id === activeMode ? "true" : "false");
    btn.addEventListener("click", () => void applyDevFixtureMode(id));
    bar.append(btn);
  }
}

async function applyDevFixtureMode(mode) {
  const fx = buildBreakUiFixtures(mode);
  state.rpcOverride = (method, args) => devFixtureRpc(fx, method, args);
  Object.assign(state, {
    accessMode: "collaborate", activeSessionId: "", activeSession: null, activeProjectCwd: "",
    activeNote: null, activePaper: null, limits: { sessions: 80, files: 80, papers: 80 },
  });
  const u = new URL(window.location.href);
  u.searchParams.set("data", mode);
  window.history.replaceState({}, "", u.pathname + u.search);
  mountDevFixtureToggle(mode);
  state.paired = true;
  els.pairScreen.hidden = true;
  els.appScreen.hidden = false;
  updateModeUI();
  await Promise.all([refreshSessions(), loadModels(), loadProjects(), loadKnowledgeData(), loadPapers()]);
  if (!state.sessions.length) {
    els.sessionTitle.textContent = "对话";
    renderChat(); renderChatAlerts(); renderSessionDrawer();
  }
}

async function startDevFixtures() {
  const mode = resolveDevFixtureMode();
  if (!mode) return false;
  await applyDevFixtureMode(mode);
  return true;
}
`;

export const MOBILE_WEB_DEV_FIXTURES_JS = `${MOBILE_WEB_BREAK_UI_JS}\n${DEV_FIXTURES_RUNTIME_JS}`;
