export type ServiceEnv = {
  port: number;
  token: string;
  dataDir: string;
  opencodeUrl: string;
  callbackUrl: string;
};

export function isLoopback(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

export function readEnv(env: NodeJS.ProcessEnv = process.env): ServiceEnv {
  const port = Number(env.OPENCHAMBER_SERVICE_PORT);
  const token = env.OPENCHAMBER_SERVICE_TOKEN;
  const dataDir = env.OPENCHAMBER_SERVICE_DATA_DIR;
  const opencodeUrl = env.OPENCHAMBER_OPENCODE_URL;
  const callbackUrl = env.OPENCHAMBER_HOST_CALLBACK_URL;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('invalid service port');
  if (!token) throw new Error('missing service token');
  if (!dataDir) throw new Error('missing service data directory');
  if (!isLoopback(opencodeUrl)) throw new Error('OpenCode URL must be loopback http');
  if (!isLoopback(callbackUrl)) throw new Error('callback URL must be loopback http');
  return { port, token, dataDir, opencodeUrl: opencodeUrl!, callbackUrl: callbackUrl! };
}
