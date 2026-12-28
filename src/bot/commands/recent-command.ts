import type { Context } from "grammy";
import type { AppContainer } from "../../app/bootstrap/app-container.js";
import type { InteractionState } from "../../app/types/interaction.js";
import { loadRecentSessions } from "../../app/services/recent-sessions-service.js";
import { getCurrentSession } from "../../app/services/session-service.js";
import { config } from "../../config.js";
import { t } from "../../i18n/index.js";
import { logger } from "../../utils/logger.js";
import { appendInlineMenuCancelButton, replyWithInlineMenu } from "../menus/inline-menu.js";
import {
  buildRecentMenu,
  buildRecentTargets,
  type RecentCallbackTarget,
} from "../menus/recent-selection-menu.js";
import { recentPickerHold } from "../services/recent-picker-hold.js";

export type RecentPickerDeps = Pick<
  AppContainer,
  "interactionManager" | "keyboardManager" | "sessionCounts" | "summaryAggregator"
>;

function isRecentPickerState(state: InteractionState | null): boolean {
  return state?.kind === "inline" && state.metadata.menuKind === "recent";
}

function hasOtherInteraction(deps: RecentPickerDeps): boolean {
  const state = deps.interactionManager.getSnapshot();
  return state !== null && !isRecentPickerState(state);
}

function activeRecentMessageId(deps: RecentPickerDeps): number | null {
  const state = deps.interactionManager.getSnapshot();
  if (
    !isRecentPickerState(state) ||
    typeof state?.metadata.messageId !== "number"
  ) {
    return null;
  }

  return state.metadata.messageId;
}

function mergeRecentTargets(
  value: unknown,
  rows: Awaited<ReturnType<typeof loadRecentSessions>>,
): Record<string, RecentCallbackTarget> {
  const targets: Record<string, RecentCallbackTarget> = {};
  if (value && typeof value === "object") {
    for (const [token, raw] of Object.entries(value as Record<string, unknown>)) {
      if (!raw || typeof raw !== "object") continue;
      const { sessionId, directory } = raw as Partial<RecentCallbackTarget>;
      if (typeof sessionId === "string" && typeof directory === "string") {
        targets[token] = { sessionId, directory };
      }
    }
  }
  Object.assign(targets, buildRecentTargets(rows));
  return targets;
}

function rememberRows(
  rows: Awaited<ReturnType<typeof loadRecentSessions>>,
  deps: RecentPickerDeps,
  messageId?: number,
): void {
  const counts = deps.sessionCounts.recordRows(rows);
  deps.keyboardManager.updateSessionCounts(counts);

  const state = deps.interactionManager.getSnapshot();
  if (!isRecentPickerState(state)) {
    return;
  }

  deps.interactionManager.transition({
    metadata: {
      ...state!.metadata,
      ...(messageId === undefined ? {} : { messageId }),
      // Keep old targets too: a button from an earlier edit still resolves to
      // the session it showed, even after the list was refreshed and reordered.
      recentTargets: mergeRecentTargets(state!.metadata.recentTargets, rows),
    },
  });
}

/**
 * Opens the cross-project session picker, or refreshes the open one. It is
 * also the action behind the reply-keyboard status summary.
 */
export async function openRecentPicker(ctx: Context, deps: RecentPickerDeps): Promise<void> {
  try {
    if (ctx.chat && ctx.api) {
      deps.keyboardManager.initialize(ctx.api, ctx.chat.id);
    }

    const rows = await loadRecentSessions(config.bot.sessionsListLimit);
    if (hasOtherInteraction(deps)) {
      logger.debug("[Recent] Picker skipped: another interaction became active while loading");
      return;
    }

    if (!rows.length) {
      deps.sessionCounts.recordRows(rows);
      deps.keyboardManager.updateSessionCounts(deps.sessionCounts.getCounts());
      await ctx.reply(t("recent.empty"));
      return;
    }

    const currentSessionId = getCurrentSession()?.id;
    const { text, keyboard } = buildRecentMenu(rows, currentSessionId);
    const messageId = activeRecentMessageId(deps);

    if (messageId !== null && ctx.chat) {
      appendInlineMenuCancelButton(keyboard, "recent");
      try {
        await ctx.api.editMessageText(ctx.chat.id, messageId, text, {
          reply_markup: keyboard,
        });
        if (activeRecentMessageId(deps) !== messageId || hasOtherInteraction(deps)) {
          recentPickerHold.release("interaction_changed");
          return;
        }
        rememberRows(rows, deps, messageId);
        recentPickerHold.begin(deps.summaryAggregator, messageId);
        return;
      } catch (error) {
        logger.debug("[Recent] Could not refresh the open picker; sending a new one:", error);
      }
    }

    if (hasOtherInteraction(deps)) {
      return;
    }

    const sentMessageId = await replyWithInlineMenu(
      ctx,
      {
        menuKind: "recent",
        text,
        keyboard,
        metadata: { recentTargets: buildRecentTargets(rows) },
        shouldActivate: (state) => state === null || isRecentPickerState(state),
      },
      deps,
    );
    if (sentMessageId === null) {
      return;
    }
    rememberRows(rows, deps, sentMessageId);
    recentPickerHold.begin(deps.summaryAggregator, sentMessageId);
  } catch (error) {
    logger.error("[Recent] Failed to load sessions:", error);
    await ctx.reply(t("sessions.fetch_error"));
  }
}

export async function recentCommand(
  ctx: Context,
  deps: RecentPickerDeps,
): Promise<void> {
  await openRecentPicker(ctx, deps);
}
