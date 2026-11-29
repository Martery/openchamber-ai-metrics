// Real panel DOM observer for §9.2: drives the BUILT panel bundle in happy-dom
// against a local service and measures event -> DOM render completion.
// Returns null from createPanelObserver if the panel cannot be booted, so the
// caller can withhold UI latency rather than relabeling service-final timing.
import { Window } from 'happy-dom';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

export async function createPanelObserver({ servicePort, token, sessionId }) {
  const window = new Window({ url: 'http://127.0.0.1/' });
  // The SDK requires parent !== window for serviceRequest, while acceptSource
  // requires event.source === window.parent. Use a distinct parent stub.
  const parentStub = { postMessage: () => {} };
  Object.defineProperty(window, 'parent', { value: parentStub, configurable: true });
  const listeners = new Set();
  let nextId = 0;

  const globals = {
    window, document: window.document, navigator: window.navigator,
    HTMLElement: window.HTMLElement, Element: window.Element, Event: window.Event,
    MessageEvent: window.MessageEvent, CustomEvent: window.CustomEvent,
    Node: window.Node, location: window.location, getComputedStyle: window.getComputedStyle.bind(window)
  };
  // The UI kit touches concrete DOM constructor globals (HTMLStyleElement, etc.).
  for (const key of Object.getOwnPropertyNames(window)) {
    if (/^HTML/.test(key) || ['DocumentFragment', 'Text', 'NodeList', 'DOMParser'].includes(key)) {
      if (!(key in globals)) globals[key] = window[key];
    }
  }
  const saved = {};
  for (const [key, value] of Object.entries(globals)) {
    saved[key] = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }

  const sendToPanel = (message) => {
    if (process.env.PANEL_OBSERVER_DEBUG) console.error('panel observer: dispatch', message.type, listeners.size);
    const event = new window.MessageEvent('message', { data: message });
    Object.defineProperty(event, 'source', { value: parentStub, configurable: true });
    for (const listener of listeners) listener(event);
  };
  window.addEventListener('message', (event) => {
    const message = event.data;
    if (!message || message.channel !== 'openchamber.sdk' || message.v !== 1) return;
    if (message.type === 'hello') {
      if (process.env.PANEL_OBSERVER_DEBUG) console.error('panel observer: hello');
      sendToPanel({
        channel: 'openchamber.sdk', v: 1, type: 'ready',
        payload: {
          surface: 'panel', session: { id: sessionId }, locale: 'en-US',
          theme: {
            mode: 'dark', fontSize: '14px',
            tokens: Object.fromEntries([
              'background', 'elevated', 'foreground', 'muted', 'subtle', 'border', 'hover', 'selection',
              'focus', 'primary', 'mutedSurface', 'elevatedForeground', 'active', 'selectionForeground',
              'primaryForeground', 'primaryText', 'successText', 'warningText', 'errorText', 'infoText',
              'success', 'warning', 'error', 'info'
            ].map((key) => [key, '#888888']).concat([['font', 'sans-serif'], ['mono', 'monospace'], ['radius', '6px']]))
          }
        }
      });
      return;
    }
    if (message.type === 'service-request') {
      const { path, method = 'GET', body } = message.payload ?? {};
      if (process.env.PANEL_OBSERVER_DEBUG) console.error('panel observer: request', path);
      void (async () => {
        let response;
        try {
          response = await fetch(`http://127.0.0.1:${servicePort}${path}`, {
            method,
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(5000)
          });
          const text = await response.text();
          sendToPanel({ channel: 'openchamber.sdk', v: 1, type: 'result', id: message.id, ok: true, payload: { status: response.status, body: text } });
        } catch (error) {
          sendToPanel({ channel: 'openchamber.sdk', v: 1, type: 'result', id: message.id, ok: false, code: 'HOST_UNAVAILABLE', error: 'unavailable' });
        }
      })();
    }
  });
  // The SDK registers host listeners through window.parent; happy-dom's parent is itself.
  parentStub.postMessage = (message) => {
    if (process.env.PANEL_OBSERVER_DEBUG) console.error('panel observer: guest post', message?.type);
    if (message?.type === 'hello') {
      sendToPanel({
        channel: 'openchamber.sdk', v: 1, type: 'ready',
        payload: {
          surface: 'panel', session: { id: sessionId }, locale: 'en-US',
          theme: {
            mode: 'dark', fontSize: '14px',
            tokens: Object.fromEntries([
              'background', 'elevated', 'foreground', 'muted', 'subtle', 'border', 'hover', 'selection',
              'focus', 'primary', 'mutedSurface', 'elevatedForeground', 'active', 'selectionForeground',
              'primaryForeground', 'primaryText', 'successText', 'warningText', 'errorText', 'infoText',
              'success', 'warning', 'error', 'info'
            ].map((key) => [key, '#888888']).concat([['font', 'sans-serif'], ['mono', 'monospace'], ['radius', '6px']]))
          }
        }
      });
      return;
    }
    if (message?.type === 'service-request') {
      const { path, method = 'GET', body } = message.payload ?? {};
      void (async () => {
        try {
          const response = await fetch(`http://127.0.0.1:${servicePort}${path}`, {
            method,
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(5000)
          });
          const text = await response.text();
          sendToPanel({ channel: 'openchamber.sdk', v: 1, type: 'result', id: message.id, ok: true, payload: { status: response.status, body: text } });
        } catch {
          sendToPanel({ channel: 'openchamber.sdk', v: 1, type: 'result', id: message.id, ok: false, code: 'HOST_UNAVAILABLE', error: 'unavailable' });
        }
      })();
    }
  };
  const originalAddEventListener = window.addEventListener.bind(window);
  window.addEventListener = (type, listener, options) => {
    if (type === 'message') {
      listeners.add(listener);
      if (process.env.PANEL_OBSERVER_DEBUG) console.error('panel observer: message listener', listeners.size);
    }
    return originalAddEventListener(type, listener, options);
  };

  try {
    await import(pathToFileURL(join(process.cwd(), 'panel', 'main.js')).href);
  } catch (error) {
    if (process.env.PANEL_OBSERVER_DEBUG) console.error('panel observer import failed', error);
    for (const [key, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    return null;
  }

  const waitFor = async (predicate, timeoutMs = 3000) => {
    const started = Date.now();
    while (!predicate()) {
      if (Date.now() - started > timeoutMs) return false;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return true;
  };
  const ready = await waitFor(() => !!window.document.querySelector('.oc-value'));
  if (process.env.PANEL_OBSERVER_DEBUG) {
    console.error('panel observer: theme', window.document.documentElement.dataset.ocTheme,
      'surface', window.document.documentElement.dataset.ocSurface);
  }
  if (!ready) {
    for (const [key, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    return null;
  }

  return {
    window,
    async measure(stepId, timeoutMs = 3000) {
      const started = performance.now();
      // Simulate the host service hint arriving after the service commit.
      sendToPanel({
        channel: 'openchamber.sdk', v: 1, type: 'service-event',
        payload: { topic: 'metrics.updated', data: { sessionId, aggregateVersion: nextId++ } }
      });
      // Step rows display a 12-character short ID.
      const rendered = await waitFor(() => (window.document.body.textContent ?? '').includes(stepId.slice(0, 12)), timeoutMs);
      if (!rendered && process.env.PANEL_OBSERVER_DEBUG) {
        console.error('panel render timeout for', stepId.slice(0, 12), (window.document.body.textContent ?? '').slice(0, 400));
      }
      return rendered ? performance.now() - started : null;
    },
    close() {
      listeners.clear();
      for (const [key, descriptor] of Object.entries(saved)) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
      window.happyDOM?.abort();
    }
  };
}
