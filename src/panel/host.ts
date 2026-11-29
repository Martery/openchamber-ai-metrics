import { connectHost } from '@openchamber/sdk';
import { fail, type Envelope } from '../shared/contracts';

export const host = connectHost();

let requestGeneration = 0;
export function nextRequestGeneration(): number { requestGeneration += 1; return requestGeneration; }
export function isCurrent(generation: number): boolean { return generation === requestGeneration; }

/** Rejected transport calls are mapped to bounded, extension-authored codes. */
export function transportFailure(error: unknown): Extract<Envelope<never>, { ok: false }> {
  const code = (error as { code?: unknown } | null)?.code;
  const offline = code === 'HOST_UNAVAILABLE' || code === 'HOST_TIMEOUT' || code === 'NETWORK_ERROR';
  return {
    ok: false,
    error: {
      code: offline ? 'OFFLINE' : 'SERVICE_FAILED',
      message: offline ? 'Local service unavailable; showing cached metrics.' : 'Service request failed; showing cached metrics.',
      retryable: true
    }
  };
}

async function parse<T>(request: Promise<{ body: string }>): Promise<Envelope<T>> {
  let result: { body: string };
  try {
    result = await request;
  } catch (error) {
    // Rejected transport calls never leak upstream/error text into the UI.
    return transportFailure(error);
  }
  try {
    return JSON.parse(result.body) as Envelope<T>;
  } catch {
    return fail('INVALID_RESPONSE', 'Service response was not JSON.', false);
  }
}

export async function serviceGet<T>(path: string): Promise<Envelope<T>> {
  return parse<T>(host.serviceRequest({ method: 'GET', path }) as Promise<{ body: string }>);
}

export async function servicePost<T>(path: string, body: unknown): Promise<Envelope<T>> {
  return parse<T>(host.serviceRequest({ method: 'POST', path, body: body as never }) as Promise<{ body: string }>);
}

export function onServiceEvent(listener: (topic: string, data: unknown) => void): void {
  host.onServiceEvent((event) => listener(event.topic, event.data));
}
