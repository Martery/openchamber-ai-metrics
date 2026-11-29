export type TurnBoundary = { sessionId: string; userMessageId: string; createdAt: number };
export type ActivityPoint = { sessionId: string; createdAt: number; completedAt?: number | null };
export type Turn = {
  turnId: string;
  sessionId: string;
  userMessageId: string;
  startedAt: number;
  endedAt: number | null;
  partial: boolean;
  synthetic?: boolean;
};

export const SYNTHETIC_LEADING_TURN = '__leading_activity__';

/** Deterministic turn ID includes session identity so child sessions cannot collide with roots. */
export function turnId(sessionId: string, userMessageId: string): string {
  return `${sessionId}:${userMessageId}`;
}

/** A user message starts a turn; assistant activity up to the next user message belongs to it. */
export function groupTurns(
  boundaries: TurnBoundary[],
  activity: ActivityPoint[],
  historyComplete = false,
  completeSessions: Set<string> = new Set<string>()
): Turn[] {
  const sessions = [...new Set([...boundaries.map((b) => b.sessionId), ...activity.map((a) => a.sessionId)])];
  const turns: Turn[] = [];
  for (const sessionId of sessions) {
    const sorted = boundaries.filter((b) => b.sessionId === sessionId).sort((a, b) => a.createdAt - b.createdAt);
    const points = activity.filter((a) => a.sessionId === sessionId);
    const times = points.map((a) => a.createdAt);
    const sessionComplete = completeSessions.has(sessionId) || (completeSessions.size === 0 && historyComplete);
    const firstBoundary = sorted[0]?.createdAt ?? Number.POSITIVE_INFINITY;

    // Assistant activity before the first known user message gets a deterministic
    // synthetic partial turn so it is never silently dropped.
    const leading = points.filter((point) => point.createdAt < firstBoundary);
    if (leading.length > 0) {
      const start = Math.min(...leading.map((p) => p.createdAt));
      const ends = leading.map((p) => p.completedAt ?? p.createdAt);
      turns.push({
        turnId: turnId(sessionId, SYNTHETIC_LEADING_TURN),
        sessionId,
        userMessageId: SYNTHETIC_LEADING_TURN,
        startedAt: start,
        endedAt: Math.max(...ends),
        partial: true,
        synthetic: true
      });
    }

    for (let index = 0; index < sorted.length; index += 1) {
      const boundary = sorted[index];
      const next = sorted[index + 1];
      const inTurn = points.filter((p) => p.createdAt >= boundary.createdAt && (!next || p.createdAt < next.createdAt));
      const ends = inTurn.map((p) => p.completedAt ?? p.createdAt);
      turns.push({
        turnId: turnId(sessionId, boundary.userMessageId),
        sessionId,
        userMessageId: boundary.userMessageId,
        startedAt: boundary.createdAt,
        endedAt: ends.length ? Math.max(...ends) : null,
        // Open-tail partialness is per session: an incomplete child never marks
        // an otherwise complete parent session partial.
        partial: !next && !sessionComplete
      });
    }
  }
  return turns;
}

export function assignTurn(sessionId: string, createdAt: number | null, turns: Turn[]): string | null {
  if (createdAt === null) return null;
  const sessionTurns = turns.filter((turn) => turn.sessionId === sessionId)
    .sort((a, b) => a.startedAt - b.startedAt);
  const match = sessionTurns.find((turn, index) =>
    createdAt >= turn.startedAt && (!sessionTurns[index + 1] || createdAt < sessionTurns[index + 1].startedAt));
  return match?.turnId ?? null;
}
