/** Exact release-mode evaluator: reduced or untagged runs can never PASS. */
export function isExactRelease({ config, raw }) {
  const batches = raw.batches ?? [];
  const panelBatches = raw.panelBatches ?? [];
  return !config.diagnostic
    && config.idleSeconds === 60 && config.liveSeconds === 300
    && config.backfillReps === 3 && config.cooldownMs === 2500
    && (raw.cachedLatenciesMs?.length ?? 0) === 240
    && (raw.coldLatenciesMs?.length ?? 0) === 240
    && (raw.panelObserver?.seededIndexedSteps ?? 0) === 5
    && (raw.serviceFinalMs?.length ?? 0) >= 117
    && (raw.panelRenderMs?.length ?? 0) >= 117
    && (raw.backfillRuns?.length ?? 0) === 3
    && (raw.backfillRuns ?? []).every((run) => run.commitedPages === 500 && run.indexedSteps === 2500)
    && batches.some((b) => b.kind === 'live' && b.pid && b.batchKind === 'live')
    && batches.filter((b) => b.kind === 'backfill').length === 3
    && batches.filter((b) => b.kind === 'backfill').every((b) => b.pid && b.batchKind === 'backfill')
    && panelBatches.filter((b) => b.kind === 'cached').length === 24
    && panelBatches.filter((b) => b.kind === 'cold').length === 4
    && panelBatches.every((b) => b.pid && b.batchKind === b.kind);
}
