import type { Context } from "grammy";
import type { AppContainer } from "../../app/bootstrap/app-container.js";
import { t } from "../../i18n/index.js";
import { logger } from "../../utils/logger.js";
import {
  SESSION_PANEL_CALLBACK_PREFIX,
  SESSION_PANEL_SELECT_ACTION,
} from "../services/session-panel-service.js";
import type { RecentCallbackTarget } from "../menus/recent-selection-menu.js";
import { alert } from "./feedback.js";
import { selectRecentTarget, type RecentSelectDeps } from "./recent-callback-handler.js";

export type SessionPanelCallbackDeps = RecentSelectDeps & Pick<AppContainer, "sessionPanel">;

function callbackMessageId(ctx: Context): number | null {
  const message = ctx.callbackQuery?.message;
  if (!message || !("message_id" in message)) return null;
  return typeof message.message_id === "number" ? message.message_id : null;
}

export async function handleSessionPanelCallback(
  ctx: Context,
  deps: SessionPanelCallbackDeps,
): Promise<boolean> {
  const data = ctx.callbackQuery?.data;
  if (!data?.startsWith(SESSION_PANEL_CALLBACK_PREFIX)) return false;

  const state = deps.sessionPanel.getState();
  const chatId = ctx.chat?.id;
  const messageId = callbackMessageId(ctx);
  if (!state || state.chatId !== chatId || state.messageId !== messageId) {
    logger.debug("[SessionPanel] Stale callback ignored");
    await ctx.answerCallbackQuery({ text: t("inline.inactive_callback"), show_alert: true }).catch(() => {});
    return true;
  }

  const action = data.slice(SESSION_PANEL_CALLBACK_PREFIX.length);
  if (action === "refresh") {
    await ctx.answerCallbackQuery().catch(() => {});
    await deps.sessionPanel.refresh(ctx, deps);
    return true;
  }
  if (action === "close") {
    await ctx.answerCallbackQuery({ text: t("common.cancelled") }).catch(() => {});
    await deps.sessionPanel.close(ctx);
    return true;
  }
  if (action.startsWith(SESSION_PANEL_SELECT_ACTION)) {
    const token = action.slice(SESSION_PANEL_SELECT_ACTION.length);
    const rawTarget = state.targets[token];
    const target =
      rawTarget && typeof rawTarget === "object"
        ? (rawTarget as Partial<RecentCallbackTarget>)
        : undefined;
    if (typeof target?.sessionId !== "string" || typeof target.directory !== "string") {
      await ctx.answerCallbackQuery({ text: t("inline.inactive_callback"), show_alert: true }).catch(() => {});
      return true;
    }

    const result = await selectRecentTarget(
      ctx,
      deps,
      { sessionId: target.sessionId, directory: target.directory },
      { deleteCallbackMessage: false },
    );
    if (result === "inactive") {
      await ctx.answerCallbackQuery({ text: t("inline.inactive_callback"), show_alert: true }).catch(() => {});
    } else if (result === "filtered") {
      await alert(ctx, "projects.folder_filtered");
    } else if (result === "selected") {
      // A session pick is a user action on the panel: restore the pin if the
      // message was unpinned in Telegram, so the list stays visible.
      deps.sessionPanel.scheduleRefresh({ pin: true });
    }
    return true;
  }

  return false;
}
