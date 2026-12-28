import type { Event } from "@opencode-ai/sdk/v2";
import type { RecentSession, RecentStatus } from "../services/recent-sessions-service.js";

export interface SessionStatusCounts {
  running: number;
  idle: number;
  question: number;
  permission: number;
  unread: number;
}

interface TrackedSession {
  /** From session.status: busy/retry. Kept apart from the visible status so a pending request or unread flag does not lose it. */
  running: boolean;
  /** An unread reply stays marked while the session runs or asks something; it shows again when idle. */
  unread: boolean;
  questionIds: Set<string>;
  questionUnknown: boolean;
  permissionIds: Set<string>;
  permissionUnknown: boolean;
}

function createEmptyCounts(): SessionStatusCounts {
  return { running: 0, idle: 0, question: 0, permission: 0, unread: 0 };
}

function createTrackedSession(status: RecentStatus): TrackedSession {
  return {
    running: status === "running",
    unread: status === "unread",
    questionIds: new Set(),
    // The snapshot only carries one status per session, not the request IDs.
    questionUnknown: status === "question",
    permissionIds: new Set(),
    permissionUnknown: status === "permission",
  };
}

function visibleStatus(session: TrackedSession): RecentStatus {
  if (session.questionIds.size > 0 || session.questionUnknown) return "question";
  if (session.permissionIds.size > 0 || session.permissionUnknown) return "permission";
  if (session.running) return "running";
  if (session.unread) return "unread";
  return "idle";
}

function countStatuses(statuses: Iterable<RecentStatus>): SessionStatusCounts {
  const counts = createEmptyCounts();
  for (const status of statuses) {
    counts[status] += 1;
  }
  return counts;
}

function getEventSessionId(event: Event): string | null {
  const properties = event.properties as {
    sessionID?: string;
    info?: { sessionID?: string };
    part?: { sessionID?: string };
  };

  return properties.sessionID || properties.info?.sessionID || properties.part?.sessionID || null;
}

function getSessionParentLink(event: Event): { childId: string; parentId: string | null } | null {
  if (event.type !== "session.created" && event.type !== "session.updated") {
    return null;
  }

  const info = (event.properties as { info?: { id?: unknown; parentID?: unknown } }).info;
  if (!info || typeof info.id !== "string") {
    return null;
  }

  return {
    childId: info.id,
    parentId: typeof info.parentID === "string" && info.parentID ? info.parentID : null,
  };
}

function isAgentRequestEvent(event: Event): boolean {
  switch (event.type) {
    case "question.asked":
    case "question.replied":
    case "question.rejected":
    case "permission.asked":
    case "permission.replied":
      return true;
    default:
      return false;
  }
}

/**
 * Counts the statuses of the sessions the Recent menu knows about.
 *
 * The snapshot is replaced when the menu loads and updated incrementally from
 * the event stream, so the reply keyboard can show status counts without
 * polling every project. Per-session flags keep unread replies and pending
 * requests from being lost when another status temporarily outranks them, and
 * a subagent's request is attributed to the root session the Recent menu lists.
 */
export class SessionCountsManager {
  private sessions: Map<string, TrackedSession> | null = null;
  private counts: SessionStatusCounts | null = null;
  private readonly childToParent = new Map<string, string>();

  recordRows(rows: RecentSession[]): SessionStatusCounts {
    this.sessions = new Map(
      rows.map(({ session, status }) => [session.id, createTrackedSession(status)]),
    );
    this.counts = countStatuses([...this.sessions.values()].map(visibleStatus));
    return { ...this.counts };
  }

  getCounts(): SessionStatusCounts | null {
    return this.counts ? { ...this.counts } : null;
  }

  /** The current visible status of a tracked session, or null when it is not in the snapshot. */
  getStatus(sessionId: string): RecentStatus | null {
    const tracked = this.sessions?.get(sessionId);
    return tracked ? visibleStatus(tracked) : null;
  }

  private resolveListedSessionId(eventSessionId: string): string | null {
    if (!this.sessions) {
      return null;
    }

    if (this.sessions.has(eventSessionId)) {
      return eventSessionId;
    }

    const visited = new Set<string>();
    let current = eventSessionId;
    let parent = this.childToParent.get(current);
    while (parent && !visited.has(parent)) {
      visited.add(current);
      current = parent;
      if (this.sessions.has(current)) {
        return current;
      }
      parent = this.childToParent.get(current);
    }

    return null;
  }

  /** True when a visible count changed; callers use it to refresh the keyboard. */
  applyEvent(event: Event): boolean {
    const parentLink = getSessionParentLink(event);
    if (parentLink) {
      if (parentLink.parentId) {
        this.childToParent.set(parentLink.childId, parentLink.parentId);
      } else {
        this.childToParent.delete(parentLink.childId);
      }
    }

    if (!this.sessions) {
      return false;
    }

    const eventSessionId = getEventSessionId(event);
    if (!eventSessionId) {
      return false;
    }

    // A subagent's pending request belongs to the root session /recent lists;
    // its own run status does not.
    const listedSessionId = isAgentRequestEvent(event)
      ? this.resolveListedSessionId(eventSessionId)
      : this.sessions.has(eventSessionId)
        ? eventSessionId
        : null;
    if (!listedSessionId) {
      return false;
    }

    const tracked = this.sessions.get(listedSessionId);
    if (!tracked) {
      return false;
    }

    const before = visibleStatus(tracked);
    let changed = false;

    switch (event.type) {
      case "session.status": {
        const type = (event.properties as { status?: { type?: string } }).status?.type;
        if (type === "busy" || type === "retry") {
          if (!tracked.running) {
            tracked.running = true;
            changed = true;
          }
        } else if (type === "idle") {
          if (tracked.running) {
            tracked.running = false;
            changed = true;
          }
        }
        break;
      }
      case "session.idle":
        if (tracked.running) {
          tracked.running = false;
          changed = true;
        }
        break;
      case "question.asked": {
        const id = (event.properties as { id?: unknown }).id;
        if (typeof id === "string" && id) {
          if (tracked.questionUnknown && tracked.questionIds.size === 0) {
            tracked.questionUnknown = false;
            changed = true;
          }
          if (!tracked.questionIds.has(id)) {
            tracked.questionIds.add(id);
            changed = true;
          }
        } else if (!tracked.questionUnknown) {
          tracked.questionUnknown = true;
          changed = true;
        }
        break;
      }
      case "question.replied":
      case "question.rejected": {
        const requestId = (event.properties as { requestID?: unknown }).requestID;
        const removed = typeof requestId === "string" && tracked.questionIds.delete(requestId);
        const clearedUnknown = !removed && tracked.questionUnknown;
        if (clearedUnknown) {
          tracked.questionUnknown = false;
        }
        if (removed || clearedUnknown) {
          // The agent continues once the poll is settled; an idle event that
          // follows it is still allowed to turn this off again.
          tracked.running = true;
          changed = true;
        }
        break;
      }
      case "permission.asked": {
        const id = (event.properties as { id?: unknown }).id;
        if (typeof id === "string" && id) {
          if (tracked.permissionUnknown && tracked.permissionIds.size === 0) {
            tracked.permissionUnknown = false;
            changed = true;
          }
          if (!tracked.permissionIds.has(id)) {
            tracked.permissionIds.add(id);
            changed = true;
          }
        } else if (!tracked.permissionUnknown) {
          tracked.permissionUnknown = true;
          changed = true;
        }
        break;
      }
      case "permission.replied": {
        const requestId = (event.properties as { requestID?: unknown }).requestID;
        const removed = typeof requestId === "string" && tracked.permissionIds.delete(requestId);
        const clearedUnknown = !removed && tracked.permissionUnknown;
        if (clearedUnknown) {
          tracked.permissionUnknown = false;
        }
        if (removed || clearedUnknown) {
          tracked.running = true;
          changed = true;
        }
        break;
      }
      default:
        break;
    }

    if (!changed) {
      return false;
    }

    const after = visibleStatus(tracked);
    if (after === before) {
      return false;
    }

    this.counts = countStatuses([...this.sessions.values()].map(visibleStatus));
    return true;
  }

  reset(): void {
    this.sessions = null;
    this.counts = null;
    this.childToParent.clear();
  }
}
