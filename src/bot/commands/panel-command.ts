import type { Context } from "grammy";
import type { AppContainer } from "../../app/bootstrap/app-container.js";
import type { SessionPanelOpenDeps } from "../services/session-panel-service.js";

export async function panelCommand(
  ctx: Context,
  deps: SessionPanelOpenDeps & Pick<AppContainer, "sessionPanel">,
): Promise<void> {
  await deps.sessionPanel.open(ctx, deps);
}
