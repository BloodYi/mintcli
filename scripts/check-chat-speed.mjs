// Run inside the isolated benchmark namespace with a local Anthropic simulator.
// The fixture contains only test accounts. No production URL or login is accepted.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { chromium } from 'playwright';

const limits = {
  firstMs: 2000, fullMs: 7600, clickToSendMs: 150, initialGzipKiB: 950,
  switchMs: 400, phoneHeight: 100, phoneControls: 15, desktopControls: 22,
};
const dir = process.env.MINTCLI_BENCH_DIR;
if (!dir) throw Error('Set MINTCLI_BENCH_DIR to the isolated fixture directory');
const origin = 'http://127.0.0.1:4102';
const { token } = JSON.parse(readFileSync(join(dir, 'access.json'), 'utf8')).new;
const metrics = {};
const browser = await chromium.launch();
async function createSession() {
  const response = await fetch(origin + '/api/providers/sessions', {
    method: 'POST', redirect: 'error',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'claude', projectPath: join(dir, 'work/new-demo') }),
  });
  const result = await response.json();
  const data = result.data ?? result;
  const id = data.sessionId ?? data.session?.id ?? data.id;
  if (!response.ok || !id) throw Error('Could not create fixture session');
  return id;
}
async function pageFor(id, phone = false) {
  const page = await browser.newPage({
    serviceWorkers: 'block', isMobile: phone, hasTouch: phone,
    viewport: phone ? {width: 390, height: 844} : {width: 1440, height: 900},
  });
  page.setDefaultTimeout(12000);
  await page.addInitScript(value => {
    localStorage.setItem('auth-token', value);
    performance.setResourceTimingBufferSize(2000);
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (body) {
      if (typeof body === 'string' && body.includes('"chat.send"')) window.sentAt = performance.now();
      return send.call(this, body);
    };
  }, token);
  await page.goto(origin + '/session/' + id);
  await page.locator('[data-slot=prompt-input-textarea]').first().waitFor();
  await page.waitForTimeout(1500);
  return page;
}
async function controls(page, mobile) {
  return page.evaluate(phone => {
    const form = document.querySelector('[data-slot=prompt-input]');
    if (!form || !form.offsetHeight) throw Error('Composer missing');
    const all = document.querySelectorAll('button,a[href],select,input,textarea,[role=button],[role=tab]');
    const count = [...all].filter(e => {
      const r = e.getBoundingClientRect(), s = getComputedStyle(e);
      return r.width > 4 && r.height > 4 && r.bottom > 0 && r.top < innerHeight &&
        r.right > 0 && r.left < innerWidth && s.visibility !== 'hidden' && s.opacity !== '0' &&
        !e.closest('[inert],[aria-hidden=true],aside,.sidebar-root,[data-testid=sidebar]') &&
        !e.parentElement.closest('button,a[href]') && (phone || r.left > 288);
    }).length;
    if (count < 5) throw Error('Incomplete workspace');
    return phone ? {phoneHeight: form.offsetHeight, phoneControls: count} : {desktopControls: count};
  }, mobile);
}
try {
  const id = await createSession();
  const page = await pageFor(id);
  const paths = await page.evaluate(() => performance.getEntriesByType('resource')
    .map(entry => new URL(entry.name)).filter(url => url.origin === location.origin && /\.(js|css)$/.test(url.pathname))
    .map(url => url.pathname));
  if (!paths.some(path => path.endsWith('.js'))) throw Error('No entry assets measured');
  metrics.initialGzipKiB = Math.ceil([...new Set(['/index.html', ...paths])]
    .reduce((sum, path) => sum + gzipSync(readFileSync(join('dist', path))).length, 0) / 1024);
  const tag = 'q' + randomBytes(4).toString('hex') + 'z';
  await page.locator('[data-slot=prompt-input-textarea]').first().fill('{' + tag + '} [n=240] [ms=25] [ttft=500] go');
  const send = page.getByRole('button', {name: /^(Send|发送)$/});
  await send.evaluate(button => button.addEventListener('click', () => { window.clickedAt = performance.now(); }, {capture:true, once:true}));
  await send.click();
  await page.waitForFunction(prefix => {
    const body = document.querySelector('[data-testid=chat-transcript-region]')?.innerText ?? '';
    if (body.includes(prefix + '1 ')) window.firstAt ??= performance.now();
    if (body.includes(prefix + '240')) {
      window.fullAt = performance.now();
      return true;
    }
  }, tag);
  Object.assign(metrics, await page.evaluate(() => ({
    firstMs: Math.round(window.firstAt - window.clickedAt),
    fullMs: Math.round(window.fullAt - window.clickedAt),
    clickToSendMs: Math.round(window.sentAt - window.clickedAt),
  })));
  await page.waitForTimeout(1200);
  Object.assign(metrics, await controls(page, false));
  await page.close();
  const phone = await pageFor(id, true);
  await phone.getByText(tag + '240', {exact:false}).first().waitFor();
  Object.assign(metrics, await controls(phone, true));
  await phone.close();
  const other = await pageFor(await createSession());
  await other.locator('a[href="/session/' + id + '"]:visible').first().evaluate(link => {
    window.start = performance.now();
    link.click();
  });
  await other.waitForFunction(prefix => {
    if (!document.querySelector('[data-testid=chat-transcript-region]')?.innerText.includes(prefix + '240')) return false;
    window.elapsed = performance.now() - window.start;
    return true;
  }, tag);
  metrics.switchMs = await other.evaluate(() => Math.round(window.elapsed));
  console.table(Object.entries(limits).map(([name, limit]) => ({name, value:metrics[name], limit})));
  for (const [key, limit] of Object.entries(limits)) {
    if (!Number.isFinite(metrics[key]) || metrics[key] < 0 || metrics[key] > limit) process.exitCode = 1;
  }
} finally {
  await browser.close();
}
