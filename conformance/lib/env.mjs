// Test configuration. The API secret is read from a private env file and never printed.
//
//   BBB_CONFORMANCE_ENV   path of the env file (default ~/.bbb-conformance.env)
//   BBB_URL               API base URL, e.g. https://host/bigbluebutton/ (also read from the file)
//   BBB_SECRET            API shared secret (only from the file or the environment)
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

function readEnvFile(path) {
  const out = {};
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

const envPath = process.env.BBB_CONFORMANCE_ENV || join(homedir(), '.bbb-conformance.env');
const file = readEnvFile(envPath);

const rawUrl = process.env.BBB_URL || file.BBB_URL || '';
const secret = process.env.BBB_SECRET || file.BBB_SECRET || '';

// Normalise to the server origin and the API base (…/bigbluebutton/api).
let origin = '';
let apiBase = '';
if (rawUrl) {
  const u = new URL(rawUrl);
  origin = u.origin;
  const path = u.pathname.replace(/\/+$/, '');
  const root = path.endsWith('/api') ? path.slice(0, -4) : path || '/bigbluebutton';
  apiBase = `${origin}${root}/api`;
}

export const config = Object.freeze({
  envPath,
  origin,
  apiBase,
  hasServer: Boolean(origin),
  hasSecret: Boolean(origin && secret),
});
// The secret stays in this module; only getSecret() reads it, and nothing logs it.

export function requireServer(t) {
  if (!config.hasServer) t.skip(`no BBB_URL (set it in ${envPath} or the environment)`);
  return config.hasServer;
}

export function requireSecret(t) {
  if (!config.hasSecret) t.skip(`no BBB_SECRET in ${envPath}: tests that create meetings are skipped`);
  return config.hasSecret;
}

export function getSecret() {
  return secret;
}
