import { InlineKeyboard, type Api, type Context } from "grammy";
import type { AppContainer } from "../../app/bootstrap/app-container.js";
import type { SessionCountsManager, SessionStatusCounts } from "../../app/managers/session-counts-manager.js";
import { loadRecentSessions, type RecentSession } from "../../app/services/recent-sessions-service.js";
import { getCurrentSession } from "../../app/services/session-service.js";
import {
  getSessionPanelState,
  setSessionPanelState,
} from "../../app/stores/settings-store.js";
import type {
  SessionPanelRowState,
  SessionPanelState,
  SessionPanelTargetState,
} from "../../app/types/settings.js";
import { config } from "../../config.js";
import { t } from "../../i18n/index.js";
import { logger } from "../../utils/logger.js";
import {
  buildRecentSessionLabels,
  buildRecentTargets,
  getRecentCallbackToken,
  type RecentMenuRow,
} from "../menus/recent-selection-menu.js";

export const SESSION_PANEL_CALLBACK_PREFIX = "panel:";
export const SESSION_PANEL_SELECT_ACTION = "s:";
const PANEL_REFRESH_ACTION = "refresh";
const PANEL_CLOSE_ACTION = "close";
const REFRESH_DEBOUNCE_MS = 800;

export type SessionPanelOpenDeps = Pick<
  AppContainer,
  "interactionManager" | "keyboardManager" | "sessionCounts"
>;

function isMessageNotModified(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.toLowerCase().includes("message is not modified");
}

function countRows(rows: SessionPanelRowState[], sessionCounts: SessionCountsManager): SessionStatusCounts {
  const counts: SessionStatusCounts = { running: 0, idle: 0, question: 0, permission: 0, unread: 0 };
  for (const row of rows) {
    const status = sessionCounts.getStatus(row.sessionId) ?? row.status;
    counts[status] += 1;
  }
  return counts;
}

function isRecentPickerState(state: ReturnType<AppContainer["interactionManager"]["getSnapshot"]>): boolean {
  return state?.kind === "inline" && state.metadata.menuKind === "recent";
}

function toPanelRow(row: RecentSession): SessionPanelRowState {
  return {
    sessionId: row.session.id,
    directory: row.session.directory,
    title: row.session.title,
    status: row.status,
  };
}

function displayRows(rows: SessionPanelRowState[], sessionCounts: SessionCountsManager): RecentMenuRow[] {
  return rows.map((row) => ({
    session: { id: row.sessionId, directory: row.directory, title: row.title },
    status: sessionCounts.getStatus(row.sessionId) ?? row.status,
  }));
}

/**
 * The single pinned, editable status panel opened from the reply keyboard / `/panel`.
 * It does not occupy the interaction slot, so permission and question prompts are never replaced.
 */
export class SessionPanelService {
  private api: Api | null = null;
  private chatId: number | null = null;
  private state: SessionPanelState | null | undefined;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshInFlight: Promise<void> | null = null;
  private refreshPending = false;
  private pinOnNextRefresh = false;

  constructor(private readonly sessionCounts: SessionCountsManager) {}

  setTelegramContext(api: Api | null, chatId: number | null): void {
    this.api = api;
    this.chatId = chatId;
  }

  getState(): SessionPanelState | null {
    if (this.state === undefined) {
      this.state = getSessionPanelState() ?? null;
    }
    return this.state;
  }

  private saveState(state: SessionPanelState | null): void {
    this.state = state;
    void setSessionPanelState(state ?? undefined).catch((error) => {
      logger.warn("[SessionPanel] Failed to save panel state:", error);
    });
  }

  private mergeTargets(
    previous: Record<string, SessionPanelTargetState> | undefined,
    rows: RecentSession[],
  ): Record<string, SessionPanelTargetState> {
    const targets: Record<string, SessionPanelTargetState> = {};
    for (const [token, target] of Object.entries(previous ?? {})) {
      if (typeof target?.sessionId === "string" && typeof target?.directory === "string") {
        targets[token] = { ...target };
      }
    }
    Object.assign(targets, buildRecentTargets(rows));
    return targets;
  }

  private nextState(
    chatId: number,
    previous: SessionPanelState | null,
    rows: RecentSession[],
  ): SessionPanelState {
    const sameChat = previous?.chatId === chatId;
    return {
      chatId,
      messageId: sameChat ? previous.messageId : 0,
      rows: rows.map(toPanelRow),
      targets: this.mergeTargets(sameChat ? previous.targets : undefined, rows),
    };
  }

  private renderPanel(state: SessionPanelState): { text: string; keyboard: InlineKeyboard } {
    const rows = displayRows(state.rows, this.sessionCounts);
    const counts = this.sessionCounts.getCounts() ?? countRows(state.rows, this.sessionCounts);
    const labels = buildRecentSessionLabels(rows, getCurrentSession()?.id);
    const keyboard = new InlineKeyboard();

    for (const { sessionId, label } of labels) {
      const token = getRecentCallbackToken(sessionId);
      keyboard.text(label, `${SESSION_PANEL_CALLBACK_PREFIX}${SESSION_PANEL_SELECT_ACTION}${token}`).row();
    }
    keyboard
      .text(t("panel.refresh"), `${SESSION_PANEL_CALLBACK_PREFIX}${PANEL_REFRESH_ACTION}`)
      .text(t("panel.close"), `${SESSION_PANEL_CALLBACK_PREFIX}${PANEL_CLOSE_ACTION}`);

    const summary = [
      `⏳ ${counts.running} ${t("recent.running")}`,
      `○ ${counts.idle} ${t("recent.idle")}`,
      `🔔 ${counts.unread} ${t("recent.status.unread")}`,
      `❓ ${counts.question} ${t("recent.question")}`,
      `🔐 ${counts.permission} ${t("recent.permission")}`,
    ].join(" · ");
    const text = [
      `🗂 ${t("panel.heading")}`,
      summary,
      ...(rows.length === 0 ? ["", t("recent.empty")] : []),
    ].join("\n");

    return { text, keyboard };
  }

  private async pinMessage(api: Api, chatId: number, messageId: number): Promise<void> {
    try {
      await api.pinChatMessage(chatId, messageId, { disable_notification: true });
    } catch (error) {
      logger.debug(`[SessionPanel] Could not pin panel ${chatId}/${messageId}:`, error);
    }
  }

  private async editOrCreate(
    api: Api,
    chatId: number,
    state: SessionPanelState,
    options: { pinOnEdit: boolean; pinOnCreate: boolean },
  ): Promise<SessionPanelState | null> {
    const { text, keyboard } = this.renderPanel(state);

    if (state.messageId > 0) {
      try {
        await api.editMessageText(chatId, state.messageId, text, { reply_markup: keyboard });
        if (options.pinOnEdit) await this.pinMessage(api, chatId, state.messageId);
        return state;
      } catch (error) {
        if (isMessageNotModified(error)) {
          if (options.pinOnEdit) await this.pinMessage(api, chatId, state.messageId);
          return state;
        }
        logger.debug(
          `[SessionPanel] Could not edit panel ${chatId}/${state.messageId}; creating a new one:`,
          error,
        );
        await api.deleteMessage(chatId, state.messageId).catch(() => {});
      }
    }

    try {
      const message = await api.sendMessage(chatId, text, {
        reply_markup: keyboard,
        disable_notification: true,
      });
      const next = { ...state, chatId, messageId: message.message_id };
      if (options.pinOnCreate) await this.pinMessage(api, chatId, message.message_id);
      return next;
    } catch (error) {
      logger.warn("[SessionPanel] Failed to send the status panel:", error);
      return null;
    }
  }

  private hasOtherInteraction(deps: SessionPanelOpenDeps): boolean {
    const state = deps.interactionManager.getSnapshot();
    return state !== null && !isRecentPickerState(state);
  }

  async open(ctx: Context, deps: SessionPanelOpenDeps): Promise<void> {
    const chatId = ctx.chat?.id;
    if (chatId === undefined) return;
    this.api = ctx.api;
    this.chatId = chatId;
    deps.keyboardManager.initialize(ctx.api, chatId);

    try {
      const rows = await loadRecentSessions(config.bot.sessionsListLimit);
      if (this.hasOtherInteraction(deps)) {
        logger.debug("[SessionPanel] Panel open skipped: another interaction became active");
        return;
      }

      const counts = deps.sessionCounts.recordRows(rows);
      deps.keyboardManager.updateSessionCounts(counts);
      const previous = this.getState();
      const previousPanel =
        previous && previous.chatId === chatId && previous.messageId > 0 ? previous : null;
      const next = this.nextState(chatId, previous, rows);
      // An explicit open (reply-keyboard button or /panel) posts the panel at
      // the bottom of the chat so the session list is visible even if the old
      // message was unpinned and left far up the history.
      const target = previousPanel ? { ...next, messageId: 0 } : next;
      const applied = await this.editOrCreate(ctx.api, chatId, target, {
        pinOnEdit: true,
        pinOnCreate: true,
      });
      if (applied) {
        this.saveState(applied);
        if (previousPanel && previousPanel.messageId !== applied.messageId) {
          await ctx.api.unpinChatMessage(chatId, previousPanel.messageId).catch((error) => {
            logger.debug(
              `[SessionPanel] Could not unpin the old panel ${chatId}/${previousPanel.messageId}:`,
              error,
            );
          });
          await ctx.api.deleteMessage(chatId, previousPanel.messageId).catch((error) => {
            logger.debug(
              `[SessionPanel] Could not delete the old panel ${chatId}/${previousPanel.messageId}:`,
              error,
            );
          });
        }
      }
    } catch (error) {
      logger.error("[SessionPanel] Failed to open the status panel:", error);
      await ctx.reply(t("sessions.fetch_error"));
    }
  }

  async refresh(ctx: Context, deps: SessionPanelOpenDeps): Promise<void> {
    const chatId = ctx.chat?.id;
    if (chatId === undefined) return;
    this.api = ctx.api;
    this.chatId = chatId;

    this.clearRefreshTimer();
    // A manual refresh must read fresh data after any background edit finishes, so
    // the older cached edit can never land on top of the refreshed panel.
    if (this.refreshInFlight) await this.refreshInFlight;
    this.clearRefreshTimer();

    await this.runRefresh(async () => {
      try {
        const rows = await loadRecentSessions(config.bot.sessionsListLimit);
        const counts = deps.sessionCounts.recordRows(rows);
        deps.keyboardManager.updateSessionCounts(counts);
        const previous = this.getState();
        if (!previous || previous.chatId !== chatId) return;
        const next = this.nextState(chatId, previous, rows);
        const applied = await this.editOrCreate(ctx.api, chatId, next, {
          pinOnEdit: true,
          pinOnCreate: true,
        });
        if (applied) this.saveState(applied);
      } catch (error) {
        logger.error("[SessionPanel] Failed to refresh the status panel:", error);
      }
    });
  }

  private runRefresh(task: () => Promise<void>): Promise<void> {
    const run = task().finally(() => {
      if (this.refreshInFlight === run) this.refreshInFlight = null;
      if (this.refreshPending) {
        this.refreshPending = false;
        this.scheduleRefresh();
      }
    });
    this.refreshInFlight = run;
    return run;
  }

  private async refreshFromCache(): Promise<void> {
    const state = this.getState();
    if (!state || !this.api || this.chatId === null || state.chatId !== this.chatId) return;
    if (this.refreshInFlight) {
      this.refreshPending = true;
      return;
    }

    await this.runRefresh(async () => {
      const current = this.getState();
      if (!current || !this.api || this.chatId === null || current.chatId !== this.chatId) return;
      try {
        const pinOnEdit = this.pinOnNextRefresh;
        this.pinOnNextRefresh = false;
        const applied = await this.editOrCreate(this.api, current.chatId, current, {
          pinOnEdit,
          pinOnCreate: true,
        });
        if (applied && applied.messageId !== current.messageId) {
          this.saveState(applied);
        }
      } catch (error) {
        logger.debug("[SessionPanel] Background refresh failed:", error);
      }
    });
  }

  scheduleRefresh(options?: { pin?: boolean }): void {
    if (options?.pin) this.pinOnNextRefresh = true;
    if (!this.getState() || !this.api || this.chatId === null) return;
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.refreshFromCache();
    }, REFRESH_DEBOUNCE_MS);
    this.refreshTimer.unref?.();
  }

  private clearRefreshTimer(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    this.refreshPending = false;
    this.pinOnNextRefresh = false;
  }

  async close(ctx: Context): Promise<void> {
    const state = this.getState();
    if (!state) return;
    this.clearRefreshTimer();
    const chatId = ctx.chat?.id ?? state.chatId;
    const api = ctx.api ?? this.api;
    if (api) {
      await api.unpinChatMessage(chatId, state.messageId).catch((error) => {
        logger.debug(`[SessionPanel] Could not unpin panel ${chatId}/${state.messageId}:`, error);
      });
      await api.deleteMessage(chatId, state.messageId).catch((error) => {
        logger.debug(`[SessionPanel] Could not delete panel ${chatId}/${state.messageId}:`, error);
      });
    }
    this.saveState(null);
  }

  resetForTests(): void {
    this.clearRefreshTimer();
    this.refreshInFlight = null;
    this.pinOnNextRefresh = false;
    this.state = undefined;
    this.api = null;
    this.chatId = null;
  }
}
