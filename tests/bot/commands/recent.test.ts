import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "grammy";
import { createTestAppContainer } from "../../helpers/app-container.js";
import { recentCommand } from "../../../src/bot/commands/recent-command.js";
import { handleRecentSelect } from "../../../src/bot/callbacks/recent-callback-handler.js";
import { startInteractionForTest } from "../../helpers/interaction.js";
import { config } from "../../../src/config.js";
import { t } from "../../../src/i18n/index.js";

const mocked = vi.hoisted(() => ({
  rows: vi.fn(), get: vi.fn(), switch: vi.fn(), select: vi.fn(), detach: vi.fn(),
  currentProject: null as { worktree: string } | null,
  currentSession: null as { id: string; title: string; directory: string } | null,
}));
vi.mock("../../../src/app/services/recent-sessions-service.js", () => ({ loadRecentSessions: mocked.rows }));
vi.mock("../../../src/opencode/client.js", () => ({ opencodeClient: { session: { get: mocked.get } } }));
vi.mock("../../../src/app/services/project-switch-service.js", () => ({ switchToProject: mocked.switch }));
vi.mock("../../../src/app/stores/settings-store.js", () => ({
  getCurrentProject: () => mocked.currentProject,
  getCurrentSession: () => mocked.currentSession,
  getCurrentModel: () => ({ providerID: "openai", modelID: "gpt-4o", variant: "default" }),
  getCurrentAgent: () => "build",
}));
vi.mock("../../../src/bot/callbacks/session-callback-handler.js", () => ({ selectSessionById: mocked.select }));
vi.mock("../../../src/bot/handlers/session-switch.js", () => ({
  detachForSessionSwitch: mocked.detach,
}));

function context(data?: string): Context {
  return {
    chat: { id: 1 },
    api: {
      editMessageText: vi.fn().mockResolvedValue(true),
      deleteMessage: vi.fn().mockResolvedValue(true),
    },
    callbackQuery: data ? { data, message: { message_id: 20 } } : undefined,
    reply: vi.fn().mockResolvedValue({ message_id: 20 }),
    answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
    deleteMessage: vi.fn().mockResolvedValue(undefined),
  } as unknown as Context;
}

function target(sessionId: string, directory: string) {
  return { [sessionId]: { sessionId, directory } };
}

describe("/recent and picker", () => {
  beforeEach(() => {
    config.projectFolders.exclude = [];
    mocked.rows.mockReset(); mocked.get.mockReset();
    mocked.switch.mockReset(); mocked.select.mockReset(); mocked.detach.mockReset();
    mocked.currentProject = null;
    mocked.currentSession = null;
  });

  it("opens the picker without a project and handles the empty list", async () => {
    const deps = createTestAppContainer();
    mocked.rows.mockResolvedValueOnce([{ session: { id: "first", title: "First", directory: "/other" }, status: "idle" }])
      .mockResolvedValueOnce([]);
    const ctx = context();
    await recentCommand(ctx as never, deps);
    expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining("Recent sessions"), expect.anything());
    expect(deps.interactionManager.getSnapshot()?.metadata).toMatchObject({
      recentTargets: target("first", "/other"),
    });
    const empty = context();
    await recentCommand(empty as never, deps);
    expect(empty.reply).toHaveBeenCalledWith(expect.stringContaining("No sessions"));
  });

  it("switches to another worktree and uses the existing selection preview", async () => {
    const deps = createTestAppContainer();
    startInteractionForTest(deps.interactionManager, {
      kind: "inline", expectedInput: "callback",
      metadata: { menuKind: "recent", messageId: 20, recentTargets: target("s1", "/linked") },
    });
    mocked.get.mockResolvedValue({ data: { id: "s1", projectID: "project", directory: "/linked", time: { updated: 10 } }, error: null });
    const ctx = context("recent:s1");
    expect(await handleRecentSelect(ctx, { ...deps, bot: {} } as never)).toBe(true);
    expect(mocked.switch).toHaveBeenCalledWith(ctx, { id: "project", worktree: "/linked", name: "/linked" }, "recent_project_switched", expect.anything());
    expect(mocked.select).toHaveBeenCalledWith(ctx, expect.anything(), "s1", expect.objectContaining({ postSelectAction: "preview" }));
  });

  it("opens while busy and detaches the current session before switching", async () => {
    const deps = createTestAppContainer();
    mocked.currentProject = { worktree: "/linked" };
    mocked.currentSession = { id: "old", title: "Old", directory: "/linked" };
    deps.attachManager.attach("old", "/linked");
    deps.attachManager.markBusy("old");
    deps.foregroundSessionState.markBusy("old", "/linked");
    mocked.rows.mockResolvedValueOnce([
      { session: { id: "s1", title: "Next", directory: "/linked" }, status: "idle" },
    ]);

    const open = context();
    await recentCommand(open as never, deps);
    expect(open.reply).toHaveBeenCalledWith(expect.stringContaining("Recent sessions"), expect.anything());

    mocked.get.mockResolvedValue({
      data: { id: "s1", projectID: "project", directory: "/linked", time: { updated: 10 } },
      error: null,
    });
    const select = context("recent:s1");
    expect(await handleRecentSelect(select, { ...deps, bot: {} } as never)).toBe(true);

    expect(mocked.detach).toHaveBeenCalledWith(mocked.currentSession, expect.anything());
    expect(mocked.select).toHaveBeenCalledWith(
      select,
      expect.anything(),
      "s1",
      expect.objectContaining({ postSelectAction: "preview" }),
    );
  });

  it("rejects stale rows and leaves the current project untouched", async () => {
    const deps = createTestAppContainer();
    startInteractionForTest(deps.interactionManager, {
      kind: "inline", expectedInput: "callback",
      metadata: { menuKind: "recent", messageId: 20, recentTargets: target("s1", "/gone") },
    });
    mocked.get.mockResolvedValue({ data: null, error: new Error("gone") });
    const ctx = context("recent:s1");
    await handleRecentSelect(ctx, { ...deps, bot: {} } as never);
    expect(mocked.switch).not.toHaveBeenCalled();
    expect(mocked.select).not.toHaveBeenCalled();
  });

  it("explains newly filtered folders from still-active recent rows even if the session moved", async () => {
    config.projectFolders.exclude = ["/filtered"];
    const deps = createTestAppContainer();
    startInteractionForTest(deps.interactionManager, {
      kind: "inline", expectedInput: "callback",
      metadata: { menuKind: "recent", messageId: 20, recentTargets: target("s1", "/before") },
    });
    mocked.get.mockResolvedValue({ data: { id: "s1", directory: "/filtered/moved" } });
    const ctx = context("recent:s1");
    await handleRecentSelect(ctx, { ...deps, bot: {} } as never);
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: t("projects.folder_filtered"), show_alert: true });
    expect(mocked.switch).not.toHaveBeenCalled();
    expect(mocked.select).not.toHaveBeenCalled();
  });

  it("resolves an old button to the session it showed after the list is refreshed and reordered", async () => {
    const deps = createTestAppContainer();
    const open = context();
    mocked.rows.mockResolvedValueOnce([
      { session: { id: "a", title: "A", directory: "/repo-a" }, status: "idle" },
      { session: { id: "b", title: "B", directory: "/repo-b" }, status: "idle" },
    ]);
    await recentCommand(open as never, deps);

    const refresh = context();
    mocked.rows.mockResolvedValueOnce([
      { session: { id: "b", title: "B", directory: "/repo-b" }, status: "idle" },
      { session: { id: "c", title: "C", directory: "/repo-c" }, status: "idle" },
    ]);
    await recentCommand(refresh as never, deps);
    expect(refresh.api.editMessageText).toHaveBeenCalled();

    mocked.get.mockResolvedValue({
      data: { id: "a", projectID: "project", directory: "/repo-a", time: { updated: 10 } },
      error: null,
    });
    const select = context("recent:a");
    await handleRecentSelect(select, { ...deps, bot: {} } as never);
    expect(mocked.select).toHaveBeenCalledWith(
      select,
      expect.anything(),
      "a",
      expect.objectContaining({ postSelectAction: "preview" }),
    );
    expect(mocked.switch).toHaveBeenCalledWith(
      select,
      expect.objectContaining({ worktree: "/repo-a" }),
      expect.any(String),
      expect.anything(),
    );
  });

  it("does not open the picker if a prompt arrives while it is loading", async () => {
    const deps = createTestAppContainer();
    mocked.rows.mockImplementationOnce(async () => {
      startInteractionForTest(deps.interactionManager, {
        kind: "permission",
        expectedInput: "callback",
      });
      return [{ session: { id: "a", title: "A", directory: "/repo" }, status: "idle" }];
    });
    const ctx = context();
    await recentCommand(ctx as never, deps);

    expect(ctx.reply).not.toHaveBeenCalled();
    expect(deps.interactionManager.getSnapshot()?.kind).toBe("permission");
  });

  it("deletes the picker if a question arrives while its message is being sent", async () => {
    const deps = createTestAppContainer();
    mocked.rows.mockResolvedValueOnce([
      { session: { id: "a", title: "A", directory: "/repo" }, status: "idle" },
    ]);
    const ctx = context();
    (ctx.reply as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      startInteractionForTest(deps.interactionManager, {
        kind: "question",
        expectedInput: "mixed",
      });
      return { message_id: 20 };
    });
    await recentCommand(ctx as never, deps);

    expect(deps.interactionManager.getSnapshot()?.kind).toBe("question");
    expect(ctx.api.deleteMessage).toHaveBeenCalledWith(1, 20);
    expect(deps.sessionCounts.getCounts()).toBeNull();
  });
  });
});
