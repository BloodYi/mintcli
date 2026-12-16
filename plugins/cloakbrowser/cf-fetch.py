"""Page fetcher with switchable browser engines: CloakBrowser or Patchright (keyless).
Opens one URL, waits until the page is ready (or --wait-for text appears),
then prints a JSON result. Optional: full HTML to a file, PNG screenshot, visible text.
Read-only: one navigation, no clicks, no form submission."""
import argparse, json, re, sys, time

CHALLENGE = (
    'Just a moment',
    'Attention Required',
    'cf-chl-',
    'challenge-platform',
    'cf_chl_opt',
    'Checking your browser',
    '请稍候',
    '正在验证',
)


def challenged(title, body):
    return any(m in title for m in CHALLENGE[:2] + ('请稍候',)) or (
        'challenge-platform' in body and 'cf_chl_opt' in body
    )


def open_browser(engine, headed):
    if engine == 'patchright':
        from patchright.sync_api import sync_playwright

        pw = sync_playwright().start()
        browser = pw.chromium.launch(headless=not headed)
        return browser, pw.stop
    from cloakbrowser import launch

    browser = launch(headless=not headed, humanize=True)
    return browser, None


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('url')
    p.add_argument(
        '--engine',
        choices=('cloakbrowser', 'patchright'),
        default='cloakbrowser',
        help='browser engine to use (default: cloakbrowser)',
    )
    p.add_argument('--wait-for', default='', help='text that must appear in the HTML before returning')
    p.add_argument('--timeout', type=int, default=60, help='seconds to wait for the page to be ready')
    p.add_argument('--html', help='write full HTML here')
    p.add_argument('--screenshot', help='write a PNG screenshot here')
    p.add_argument('--full-page', action='store_true')
    p.add_argument('--text', action='store_true', help='include visible text (first 20000 chars) in the JSON')
    p.add_argument('--headed', action='store_true', help='run headed (needs a display / Xvfb)')
    a = p.parse_args()

    if not re.match(r'^https?://[^\s]+$', a.url):
        raise SystemExit('url must start with http:// or https://')

    t0 = time.time()
    browser, cleanup = open_browser(a.engine, a.headed)
    try:
        page = browser.new_page()
        status = None
        try:
            r = page.goto(a.url, timeout=90000, wait_until='domcontentloaded')
            status = r.status if r else None
        except Exception as e:
            if 'Timeout' not in type(e).__name__ + str(e):
                raise

        passed = False
        body = ''
        title = ''
        for _ in range(max(5, a.timeout)):
            try:
                body = page.content()
                title = page.title()
            except Exception:
                body = ''
                title = ''
            if body and not challenged(title, body) and (not a.wait_for or a.wait_for in body):
                passed = True
                break
            time.sleep(1)

        try:
            page.wait_for_load_state('networkidle', timeout=8000)
        except Exception:
            pass
        try:
            body = page.content()
            title = page.title()
        except Exception:
            pass

        out = {
            'ok': passed,
            'engine': a.engine,
            'url': a.url,
            'finalUrl': page.url,
            'status': status,
            'title': title,
            'challenge': challenged(title, body),
            'htmlBytes': len(body.encode()),
            'seconds': round(time.time() - t0, 1),
        }
        if a.wait_for and a.wait_for not in body:
            out['error'] = 'wait_for text not found'
        elif not passed:
            out['error'] = 'page challenge not cleared'
        if a.html:
            with open(a.html, 'w', encoding='utf-8') as fh:
                fh.write(body)
            out['html'] = a.html
        if a.screenshot:
            page.screenshot(path=a.screenshot, full_page=a.full_page)
            out['screenshot'] = a.screenshot
        if a.text:
            try:
                out['text'] = page.inner_text('body')[:20000]
            except Exception:
                out['text'] = ''
        print(json.dumps(out, ensure_ascii=False))
        sys.exit(0 if passed else 2)
    finally:
        try:
            browser.close()
        finally:
            if cleanup:
                cleanup()


if __name__ == '__main__':
    main()
