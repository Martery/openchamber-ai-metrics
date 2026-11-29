# NVIDIA Nemotron Nano Omni — bugfix final review

Verdict: **Request changes**

## Critical

1. `src/service/backfill.ts` around discovery membership write — alleged missing token/cancel/generation guard on `commitDiscoveryMembership`.
2. `src/service/backfill.ts` recent selection — reviewer recommended bounded `getJobsForSession()` instead of direct `findJob(sessionId,'own','recent')`. This contradicts the architect's later ruling that direct own/recent selection is required.

## High-severity notes

- Cursor sourceGeneration binding looked correct.
- Permission/decode fail-closed behavior looked correct.
- Source-resolution generation assignment looked correct.

## Missing tests

- Invalidated runner cannot call `commitDiscoveryMembership`.
- Latest own/recent selection with newer completed full jobs.

## Release readiness

Not ready until the two claimed critical defects are resolved and the full suite reruns. Real-host smoke remains blocked by operator inputs; RB-08 remains accepted-deviation.
