import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "grammy";
import { createTestAppContainer } from "../../helpers/app-container.js";

const mocked = vi.hoisted(() => ({
  rows: vi.fn(), get: vi.fn(), switch: vi.fn(), select: vi.fn(), detach: vi.fn(),
  currentProject: null as { worktree: string } | null,
  currentSession: null as { id: string; title: string; directory: string } | null,
}));
vi.mock("../../../src/app/services/recent-sessions-service.js", () => ({
  loadRecentSessions: mocked.rows,
}));
vi.mock("../../../src/opencode/client.js", () => ({
  opencodeClient: { session: { get: mocked.get } },
}));
vi.mock("../../../src/app/services/project-switch-service.js", () => ({ switchToProject: mocked.switch }));
vi.mock("../../../src/app/stores/settings-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/app/stores/settings-store.js")>();
  return {
    ...actual,
    getCurrentProject: () => mocked.currentProject,
    getCurrentSession: () => mocked.currentSession,
  };
});
vi.mock("../../../src/bot/callbacks/session-callback-handler.js", () => ({
  selectSessionById: mocked.select,
}));
vi.mock("../../../src/bot/handlers/session-switch.js", () => ({
  detachForSessionSwitch: mocked.detach,
}));

function row(id: string, status = "idle") {
  return { session: { id, directory: "/repo", title: id, time: { created: 1, updated: 1 } }, status };
}

function panelApi() {
  return {
    sendMessage: vi.fn().mockResolvedValue({ message_id: 55 }),
    editMessageText: vi.fn().mockResolvedValue(true),
    deleteMessage: vi.fn().mockResolvedValue(true),
    pinChatMessage: vi.fn().mockResolvedValue(true),
    unpinChatMessage: vi.fn().mockResolvedValue(true),
  };
}

function callbackContext(data: string, messageId = 55) {
  const api = panelApi();
  return {
    chat: { id: 1 },
    api,
    callbackQuery: { data, message: { message_id: messageId } },
    answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
    reply: vi.fn().mockResolvedValue({ message_id: 90 }),
  } as unknown as Context & { api: ReturnType<typeof panelApi> };
}

async function openTestPanel(deps: ReturnType<typeof createTestAppContainer>) {
  const ctx = callbackContext("panel:refresh");
  mocked.rows.mockResolvedValueOnce([row("a"), row("b")]);
  await deps.sessionPanel.open({ ...ctx, callbackQuery: undefined } as never, deps);
  return ctx;
}

beforeEach(() => {
  mocked.rows.mockReset();
  mocked.get.mockReset();
  mocked.switch.mockReset();
  mocked.select.mockReset();
  mocked.detach.mockReset();
  mocked.currentProject = null;
  mocked.currentSession = null;
});

describe("session panel callbacks", () => {
  it("switches to a session from the panel without deleting the panel", async () => {
    const deps = createTestAppContainer();
    const ctx = await openTestPanel(deps);
    mocked.get.mockResolvedValue({
      data: { id: "a", projectID: "project", directory: "/repo", time: { updated: 10 } },
      error: null,
    });

    const callback = callbackContext("panel:s:a");
    callback.api = ctx.api;
    const { handleSessionPanelCallback } = await import(
      "../../../src/bot/callbacks/session-panel-callback-handler.js"
    );
    expect(await handleSessionPanelCallback(callback, { ...deps, bot: {} } as never)).toBe(true);
    expect(mocked.select).toHaveBeenCalledWith(
      callback,
      expect.anything(),
      "a",
      expect.objectContaining({ deleteCallbackMessage: false }),
    );
    expect(deps.sessionPanel.getState()?.messageId).toBe(55);
  });

  it("re-pins the panel when a session is selected from an unpinned panel", async () => {
    vi.useFakeTimers();
    try {
      const deps = createTestAppContainer();
      const ctx = await openTestPanel(deps);
      mocked.get.mockResolvedValue({
        data: { id: "a", projectID: "project", directory: "/repo", time: { updated: 10 } },
        error: null,
      });
      ctx.api.pinChatMessage.mockClear();
      const callback = callbackContext("panel:s:a");
      callback.api = ctx.api;
      const { handleSessionPanelCallback } = await import(
        "../../../src/bot/callbacks/session-panel-callback-handler.js"
      );

      await handleSessionPanelCallback(callback, { ...deps, bot: {} } as never);
      await vi.advanceTimersByTimeAsync(800);

      expect(ctx.api.pinChatMessage).toHaveBeenCalledWith(1, 55, { disable_notification: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a stale panel message", async () => {
    const deps = createTestAppContainer();
    await openTestPanel(deps);
    const callback = callbackContext("panel:s:a", 999);
    const { handleSessionPanelCallback } = await import(
      "../../../src/bot/callbacks/session-panel-callback-handler.js"
    );

    await handleSessionPanelCallback(callback, { ...deps, bot: {} } as never);

    expect(mocked.get).not.toHaveBeenCalled();
    expect(callback.answerCallbackQuery).toHaveBeenCalledWith(
      expect.objectContaining({ show_alert: true }),
    );
  });

  it("refreshes the panel through Telegram edit in place", async () => {
    const deps = createTestAppContainer();
    const ctx = await openTestPanel(deps);
    mocked.rows.mockResolvedValueOnce([row("b", "running")]);
    const callback = callbackContext("panel:refresh");
    callback.api = ctx.api;
    const { handleSessionPanelCallback } = await import(
      "../../../src/bot/callbacks/session-panel-callback-handler.js"
    );

    await handleSessionPanelCallback(callback, { ...deps, bot: {} } as never);

    expect(ctx.api.editMessageText).toHaveBeenCalledWith(
      1,
      55,
      expect.stringContaining("⏳ 1 running"),
      expect.objectContaining({ reply_markup: expect.anything() }),
    );
    expect(deps.sessionPanel.getState()?.rows.map((item) => item.sessionId)).toEqual(["b"]);
  });

  it("closes the panel with unpin and delete", async () => {
    const deps = createTestAppContainer();
    const ctx = await openTestPanel(deps);
    const callback = callbackContext("panel:close");
    callback.api = ctx.api;
    const { handleSessionPanelCallback } = await import(
      "../../../src/bot/callbacks/session-panel-callback-handler.js"
    );

    await handleSessionPanelCallback(callback, { ...deps, bot: {} } as never);

    expect(ctx.api.unpinChatMessage).toHaveBeenCalledWith(1, 55);
    expect(ctx.api.deleteMessage).toHaveBeenCalledWith(1, 55);
    expect(deps.sessionPanel.getState()).toBeNull();
  });
});
