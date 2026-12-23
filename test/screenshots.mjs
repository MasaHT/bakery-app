/**
 * Phone-size screenshots of fast-save UI states (made-up data only).
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

import { resolveShotDir } from './shot-dir.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const outDir = resolveShotDir();

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8'
};

function serve() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/') rel = '/index.html';
    const file = path.join(root, rel.replace(/^\//, ''));
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404); return res.end('missing');
    }
    const ext = path.extname(file);
    res.writeHead(200, { 'Content-Type': TYPES[ext] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

async function main() {
  fs.mkdirSync(outDir, { recursive: true });
  const { server, url } = await serve();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true
  });

  await page.goto(`${url}/test/ui-states.html`, { waitUntil: 'networkidle' });
  await page.screenshot({
    path: path.join(outDir, 'phone_fast_save_states.png'),
    fullPage: true
  });

  // Separate close-ups of refused and needs_check rows via clip of full page sections
  await page.evaluate(() => {
    document.querySelectorAll('.outbox-item').forEach((el) => { el.style.display = 'none'; });
    document.querySelector('.st-rejected').style.display = 'block';
    document.querySelector('.outbox-bar h3').textContent = '1 save(s) need a look';
  });
  await page.screenshot({
    path: path.join(outDir, 'phone_refused_stock_left.png'),
    fullPage: true
  });

  await page.evaluate(() => {
    document.querySelectorAll('.outbox-item').forEach((el) => { el.style.display = 'none'; });
    document.querySelector('.st-needs_check').style.display = 'block';
    document.querySelector('.outbox-bar h3').textContent = '1 save(s) need a look';
  });
  await page.screenshot({
    path: path.join(outDir, 'phone_needs_check.png'),
    fullPage: true
  });

  await page.evaluate(() => {
    document.querySelectorAll('.outbox-item').forEach((el) => { el.style.display = 'none'; });
    document.querySelector('.st-accepted').style.display = 'block';
    document.querySelector('.outbox-bar h3').textContent = '1 save(s) saved, finishing…';
  });
  await page.screenshot({
    path: path.join(outDir, 'phone_saved_pending_sync.png'),
    fullPage: true
  });

  await browser.close();
  server.close();
  console.log('screenshots written to', outDir);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
