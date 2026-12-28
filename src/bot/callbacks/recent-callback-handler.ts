import type { Context } from "grammy";
import type { AppContainer } from "../../app/bootstrap/app-container.js";
import { opencodeClient } from "../../opencode/client.js";
import { getCurrentProject } from "../../app/stores/settings-store.js";
import { getCurrentSession } from "../../app/services/session-service.js";
import { switchToProject } from "../../app/services/project-switch-service.js";
import { isProjectFolderAllowed } from "../../app/services/project-folder-filter.js";
import { t } from "../../i18n/index.js";
import { logger } from "../../utils/logger.js";
import { ensureActiveInlineMenu } from "../menus/inline-menu.js";
import { RECENT_CALLBACK_PREFIX, type RecentCallbackTarget } from "../menus/recent-selection-menu.js";
import { createProjectSwitchPresentation } from "../services/project-switch-presentation.js";
import { selectSessionById, type SessionSelectDeps } from "./session-callback-handler.js";
import { alert, failure } from "./feedback.js";
import { detachForSessionSwitch } from "../handlers/session-switch.js";
import { recentPickerHold } from "../services/recent-picker-hold.js";

export type RecentSelectDeps = SessionSelectDeps &
  Pick<
    AppContainer,
    | "assistantRunState"
    | "backgroundSessionTracker"
    | "goalManager"
    | "keyboardManager"
    | "resetAggregator"
    | "sessionCounts"
  >;

export type RecentTargetSelectionResult = "selected" | "inactive" | "filtered" | "error";

/** Switches to a session picked from the Recent menu or the pinned panel. */
export async function selectRecentTarget(
  ctx: Context,
  deps: RecentSelectDeps,
  target: RecentCallbackTarget,
  options: { deleteCallbackMessage: boolean },
): Promise<RecentTargetSelectionResult> {
  const { sessionId, directory } = target;
  const previousProject = getCurrentProject();
  try {
    const { data: session, error } = await opencodeClient.session.get({ sessionID: sessionId, directory });
    if (error || session?.id !== sessionId || session.parentID) {
      return "inactive";
    }
    if (!isProjectFolderAllowed(session.directory)) {
      return "filtered";
    }
    if (session.directory !== directory) {
      return "inactive";
    }

    recentPickerHold.release("selected");
    const currentSession = getCurrentSession();
    if (currentSession && currentSession.id !== sessionId) {
      try {
        await detachForSessionSwitch(currentSession, deps);
      } catch (error) {
        logger.error(`[Recent] Failed to release the current session before switching:`, error);
        deps.resetInteractions("recent_switch_error");
        await failure(ctx, "sessions.select_error");
        return "error";
      }
    }

    if (getCurrentProject()?.worktree !== directory) {
      const project = { id: session.projectID, worktree: directory, name: directory };
      await switchToProject(ctx, project, "recent_project_switched", {
        ...deps,
        presentation: createProjectSwitchPresentation(deps),
      });
    }
    await selectSessionById(ctx, deps, sessionId, {
      source: "menu", deleteCallbackMessage: options.deleteCallbackMessage,
      removeCallbackReplyMarkup: false,
      postSelectAction: "preview", resolvedSession: session,
    });
    return "selected";
  } catch (error) {
    deps.resetInteractions("recent_select_error");
    logger.error(`[Recent] Failed to select session ${sessionId} in ${directory}:`, error);
    await failure(ctx, "sessions.select_error");
    if (ctx.chat && getCurrentProject()?.worktree !== previousProject?.worktree) {
      await deps.keyboardManager.sendKeyboardUpdate(ctx.chat.id);
    }
    return "error";
  }
}

export async function handleRecentSelect(ctx: Context, deps: RecentSelectDeps): Promise<boolean> {
  const data = ctx.callbackQuery?.data;
  if (!data?.startsWith(RECENT_CALLBACK_PREFIX)) return false;
  if (!(await ensureActiveInlineMenu(ctx, "recent", deps))) return true;

  const token = data.slice(RECENT_CALLBACK_PREFIX.length);
  const metadata = deps.interactionManager.getSnapshot()?.metadata;
  const targets = metadata?.recentTargets;
  const rawTarget =
    targets && typeof targets === "object"
      ? (targets as Record<string, unknown>)[token]
      : undefined;
  const target =
    rawTarget && typeof rawTarget === "object"
      ? (rawTarget as Partial<RecentCallbackTarget>)
      : undefined;
  const sessionId = target?.sessionId;
  const directory = target?.directory;
  if (typeof sessionId !== "string" || typeof directory !== "string") {
    await ctx.answerCallbackQuery({ text: t("inline.inactive_callback"), show_alert: true });
    return true;
  }

  const result = await selectRecentTarget(ctx, deps, { sessionId, directory }, {
    deleteCallbackMessage: true,
  });
  if (result === "inactive") {
    await ctx.answerCallbackQuery({ text: t("inline.inactive_callback"), show_alert: true });
  } else if (result === "filtered") {
    await alert(ctx, "projects.folder_filtered");
  }
  return true;
}
