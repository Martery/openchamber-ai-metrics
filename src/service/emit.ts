import { createServiceHost } from '@openchamber/sdk';
import type { ServiceHint } from '../shared/contracts';
import type { ServiceEnv } from './env';

export class Emitter {
  private readonly host: ReturnType<typeof createServiceHost>;
  private readonly lastSent = new Map<string, number>();
  private windowStart = Date.now();
  private windowCount = 0;
  private windowChars = 0;

  constructor(
    env: ServiceEnv,
    private readonly rootResolver: (sessionId: string) => string = (id) => id,
    private readonly revisionResolver: (sessionId: string, aggregateVersion: number) => number = (_id, version) => version
  ) {
    this.host = createServiceHost({
      env: {
        OPENCHAMBER_HOST_CALLBACK_URL: env.callbackUrl,
        OPENCHAMBER_SERVICE_TOKEN: env.token
      }
    });
  }

  private globalAllow(payload: ServiceHint, now: number): boolean {
    if (now - this.windowStart >= 1000) {
      this.windowStart = now;
      this.windowCount = 0;
      this.windowChars = 0;
    }
    const chars = JSON.stringify(payload).length;
    if (this.windowCount >= 30 || this.windowChars + chars > 256_000) return false;
    this.windowCount += 1;
    this.windowChars += chars;
    return true;
  }

  hint(sessionId: string, aggregateVersion: number): void {
    const rootId = this.rootResolver(sessionId);
    const now = Date.now();
    const last = this.lastSent.get(rootId) ?? 0;
    if (now - last < 1000) return; // child updates coalesce to one root hint per second
    // The root hint must carry the root/global revision, not the child's own.
    const payload: ServiceHint = { sessionId: rootId, aggregateVersion: this.revisionResolver(sessionId, aggregateVersion) };
    if (!this.globalAllow(payload, now)) return; // drop hints, never drop metric data
    this.lastSent.set(rootId, now);
    void this.host.emit('metrics.updated', payload).catch(() => { /* hints are droppable */ });
  }
}
