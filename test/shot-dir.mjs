/**
 * Screenshot output folder for browser tests.
 * Prefer BAKERY_TEST_SHOTS; else try /opt/cursor/artifacts; else test/artifacts
 * next to this file (writable on a normal machine).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

export function resolveShotDir() {
  const fromEnv = process.env.BAKERY_TEST_SHOTS;
  if (fromEnv && String(fromEnv).trim()) {
    const dir = path.resolve(String(fromEnv).trim());
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  const preferred = '/opt/cursor/artifacts';
  try {
    fs.mkdirSync(preferred, { recursive: true });
    fs.accessSync(preferred, fs.constants.W_OK);
    return preferred;
  } catch (e) {
    const fallback = path.join(here, 'artifacts');
    fs.mkdirSync(fallback, { recursive: true });
    return fallback;
  }
}
