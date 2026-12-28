import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "grammy";
import { createTestAppContainer } from "../../helpers/app-container.js";
import { startInteractionForTest } from "../../helpers/interaction.js";
import { getSessionPanelState } from "../../../src/app/stores/settings-store.js";
import { SessionPanelService } from "../../../src/bot/services/session-panel-service.js";

const mocked = vi.hoisted(() => ({ rows: vi.fn() }));
vi.mock("../../../src/app/services/recent-sessions-service.js", () => ({
  loadRecentSessions: mocked.rows,
}));

function row(id: string, directory = "/repo", status = "idle", title = id) {
  return {
    session: { id, directory, title, time: { created: 1, updated: 1 } },
    status,
  };
}

type MockFn = ReturnType<typeof vi.fn>;
type PanelContext = Omit<Context, "api"> & {
  api: {
    sendMessage: MockFn;
    editMessageText: MockFn;
    deleteMessage: MockFn;
    pinChatMessage: MockFn;
    unpinChatMessage: MockFn;
  };
};

function context(): PanelContext {
  return {
    chat: { id: 1 },
    api: {
      sendMessage: vi.fn().mockResolvedValue({ message_id: 55 }),
      editMessageText: vi.fn().mockResolvedValue(true),
      deleteMessage: vi.fn().mockResolvedValue(true),
      pinChatMessage: vi.fn().mockResolvedValue(true),
      unpinChatMessage: vi.fn().mockResolvedValue(true),
    },
    reply: vi.fn().mockResolvedValue({ message_id: 99 }),
  } as unknown as PanelContext;
}

beforeEach(() => {
  mocked.rows.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("SessionPanelService", () => {
  it("sends one status panel, pins it and keeps stable session callbacks", async () => {
    const deps = createTestAppContainer();
    const ctx = context();
    mocked.rows.mockResolvedValueOnce([row("a", "/repo-a", "idle", "Alpha"), row("b", "/repo-b", "running", "Beta")]);

    await deps.sessionPanel.open(ctx as never, deps);

    expect(ctx.api.sendMessage).toHaveBeenCalledTimes(1);
    const [chatId, text, options] = ctx.api.sendMessage.mock.calls[0]!;
    expect(chatId).toBe(1);
    expect(text).toContain("Active sessions");
    expect(text).toContain("⏳ 1 running");
    const buttons = (options.reply_markup.inline_keyboard as Array<Array<{ text: string; callback_data: string }>>).flat();
    expect(buttons.map((button) => button.callback_data)).toEqual([
      "panel:s:a",
      "panel:s:b",
      "panel:refresh",
      "panel:close",
    ]);
    expect(ctx.api.pinChatMessage).toHaveBeenCalledWith(1, 55, { disable_notification: true });
    expect(getSessionPanelState()).toMatchObject({ chatId: 1, messageId: 55 });
    expect(deps.sessionPanel.getState()?.messageId).toBe(55);
  });

  it("edits the existing panel on reopen and keeps old targets for stale buttons", async () => {
    const deps = createTestAppContainer();
    const ctx = context();
    mocked.rows.mockResolvedValueOnce([row("a"), row("b")]);
    await deps.sessionPanel.open(ctx as never, deps);

    mocked.rows.mockResolvedValueOnce([row("b"), row("c")]);
    await deps.sessionPanel.open(ctx as never, deps);

    expect(ctx.api.sendMessage).toHaveBeenCalledTimes(1);
    expect(ctx.api.editMessageText).toHaveBeenCalledWith(
      1,
      55,
      expect.stringContaining("Active sessions"),
      expect.objectContaining({ reply_markup: expect.anything() }),
    );
    const state = deps.sessionPanel.getState();
    expect(state?.rows.map((item) => item.sessionId)).toEqual(["b", "c"]);
    expect(state?.targets.a).toEqual({ sessionId: "a", directory: "/repo" });
  });

  it("updates the same message from cached rows after the debounce", async () => {
    vi.useFakeTimers();
    const deps = createTestAppContainer();
    const ctx = context();
    mocked.rows.mockResolvedValueOnce([row("a", "/repo", "idle")]);
    await deps.sessionPanel.open(ctx as never, deps);
    ctx.api.editMessageText.mockClear();

    deps.sessionCounts.applyEvent({
      id: "1",
      type: "session.status",
      properties: { sessionID: "a", status: { type: "busy" } },
    } as never);
    deps.sessionPanel.scheduleRefresh();
    await vi.advanceTimersByTimeAsync(800);

    expect(ctx.api.editMessageText).toHaveBeenCalledTimes(1);
    expect(ctx.api.editMessageText.mock.calls[0]?.[2]).toContain("⏳ 1 running");
    expect(ctx.api.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("recreates the panel when Telegram refuses to edit the old message", async () => {
    const store = await import("../../../src/app/stores/settings-store.js");
    await store.setSessionPanelState({
      chatId: 1,
      messageId: 55,
      rows: [{ sessionId: "a", directory: "/repo", title: "a", status: "idle" }],
      targets: { a: { sessionId: "a", directory: "/repo" } },
    });
    const deps = createTestAppContainer();
    const ctx = context();
    ctx.api.editMessageText.mockRejectedValueOnce(new Error("Bad Request: message can't be edited"));
    ctx.api.sendMessage.mockResolvedValueOnce({ message_id: 56 });
    mocked.rows.mockResolvedValueOnce([row("a")]);

    await deps.sessionPanel.open(ctx as never, deps);

    expect(ctx.api.deleteMessage).toHaveBeenCalledWith(1, 55);
    expect(ctx.api.sendMessage).toHaveBeenCalledTimes(1);
    expect(ctx.api.pinChatMessage).toHaveBeenCalledWith(1, 56, { disable_notification: true });
    expect(deps.sessionPanel.getState()?.messageId).toBe(56);
  });

  it("treats a not-modified edit as success", async () => {
    const deps = createTestAppContainer();
    const ctx = context();
    mocked.rows.mockResolvedValueOnce([row("a")]);
    await deps.sessionPanel.open(ctx as never, deps);
    ctx.api.editMessageText.mockClear();
    ctx.api.editMessageText.mockRejectedValueOnce(new Error("Bad Request: message is not modified"));

    mocked.rows.mockResolvedValueOnce([row("a")]);
    await deps.sessionPanel.open(ctx as never, deps);

    expect(ctx.api.sendMessage).toHaveBeenCalledTimes(1);
    expect(deps.sessionPanel.getState()?.messageId).toBe(55);
  });

  it("unpins and deletes the panel on close", async () => {
    const deps = createTestAppContainer();
    const ctx = context();
    mocked.rows.mockResolvedValueOnce([row("a")]);
    await deps.sessionPanel.open(ctx as never, deps);

    await deps.sessionPanel.close(ctx as never);

    expect(ctx.api.unpinChatMessage).toHaveBeenCalledWith(1, 55);
    expect(ctx.api.deleteMessage).toHaveBeenCalledWith(1, 55);
    expect(deps.sessionPanel.getState()).toBeNull();
    expect(getSessionPanelState()).toBeUndefined();
  });

  it("does not send a panel over a prompt that arrives while loading", async () => {
    const deps = createTestAppContainer();
    const ctx = context();
    mocked.rows.mockImplementationOnce(async () => {
      startInteractionForTest(deps.interactionManager, {
        kind: "permission",
        expectedInput: "callback",
      });
      return [row("a")];
    });

    await deps.sessionPanel.open(ctx as never, deps);

    expect(ctx.api.sendMessage).not.toHaveBeenCalled();
    expect(deps.interactionManager.getSnapshot()?.kind).toBe("permission");
  });

  it("loads persisted panel state in a new service", async () => {
    const store = await import("../../../src/app/stores/settings-store.js");
    await store.setSessionPanelState({
      chatId: 1,
      messageId: 77,
      rows: [],
      targets: {},
    });
    const container = createTestAppContainer();
    const fresh = new SessionPanelService(container.sessionCounts);
    expect(fresh.getState()).toMatchObject({ messageId: 77 });
  });
});
