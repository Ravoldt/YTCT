"""Offline Chromium integration. Uses an isolated browser profile, test helper and fixture model."""
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.request import urlopen
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
prompts = []
video = 'example1234'
sample = 'I heard the piano at 1:37, just after the drums.'
caption = 'A quiet upright piano enters.'
initial = {
    'currentVideoEndpoint': {'watchEndpoint': {'videoId': video}},
    'itemSectionRenderer': {'targetId': 'comments-section', 'contents': [
        {'continuationItemRenderer': {'continuationEndpoint': {'continuationCommand': {'token': 'example'}}}}]},
    'engagementPanels': [{'engagementPanelSectionListRenderer': {'panelIdentifier': 'engagement-panel-searchable-transcript',
        'content': {'continuationItemRenderer': {'continuationEndpoint': {'getTranscriptEndpoint': {'params': 'test'}}}}}}],
}
page_data = {
    'onResponseReceivedEndpoints': [{'appendContinuationItemsAction': {'targetId': 'comments-section', 'continuationItems': [
        {'commentsHeaderRenderer': {'countText': {'simpleText': '1 comment'}}},
        {'commentThreadRenderer': {'commentViewModel': {'commentId': 'abc'}}}]}}],
    'frameworkUpdates': {'entityBatchUpdate': {'mutations': [{'payload': {'commentEntityPayload': {
        'properties': {'commentId': 'abc', 'content': {'content': sample}, 'publishedTime': '2 days ago', 'replyLevel': 0},
        'author': {'displayName': '@Cal', 'channelId': 'UC' + 'z' * 22},
        'toolbar': {'likeCountNotliked': '57', 'replyCount': '0'}}}}]}},
}
html = """<!doctype html><title>Inside a song - YouTube</title>
<script>window.ytcfg = {data_:{INNERTUBE_API_KEY:'fake', INNERTUBE_CONTEXT:{client:{}}}};
window.ytInitialData = %s;
window.ytInitialPlayerResponse = {videoDetails:{videoId:'example1234',title:'Inside a song',author:'Demo'}};
</script><div id="movie_player"></div><div id="comments"></div>""" % json.dumps(initial)


def route(r):
    url = r.request.url
    if url.startswith('https://www.youtube.com/watch?'):
        return r.fulfill(content_type='text/html', body=html)
    if url.startswith('https://www.youtube.com/youtubei/v1/next'):
        return r.fulfill(json=page_data)
    if url.startswith('https://www.youtube.com/youtubei/v1/get_transcript'):
        return r.fulfill(json={'content': [{'transcriptSegmentRenderer': {'startMs': '97000', 'snippet': {'simpleText': caption}}}]})
    if url.startswith('https://i.ytimg.com/'):
        return r.fulfill(path=str(ROOT / 'mobile/public/icon-512.png'), content_type='image/png')
    if url.startswith(('http://127.0.0.1:', 'chrome-extension://')):
        return r.continue_()
    r.abort()


class Model(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        if not self.path.endswith('/chat/completions'):
            self.send_response(200)
            self.end_headers()
            return
        prompts.append(data['messages'])
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        for chunk in ['A viewer heard **piano** [C1]', ' just after the drums at 1:37.']:
            self.wfile.write(('data: ' + json.dumps({'choices': [{'delta': {'content': chunk}}]}) + '\n\n').encode())
            self.wfile.flush()
            time.sleep(.55)
        self.wfile.write(b'data: [DONE]\n\n')


def exercise(temp, desktop, site, endpoint):
    ext = temp / 'extension'
    shutil.copytree(ROOT / 'extension', ext)
    # Use dynamically allocated, isolated ports and pregrant loopback instead of showing a browser prompt.
    for name in ['mobile-setup.mjs', 'mobile-worker.mjs']:
        file = ext / name
        file.write_text(file.read_text(encoding='utf-8').replace('127.0.0.1:47821', desktop), encoding='utf-8')
    manifest = json.loads((ext / 'manifest.json').read_text())
    manifest['host_permissions'].append('http://localhost/*')
    (ext / 'manifest.json').write_text(json.dumps(manifest))
    pairing = urlopen('http://' + desktop).read().decode()
    codes = {k: re.search('id="' + k + '">([0-9]{8})', pairing)[1] for k in ['pc', 'phone']}
    errors = []
    with sync_playwright() as pw:
        options = {'channel': 'chromium'}
        if os.getenv('YTCT_CHROMIUM'):
            options = {'executable_path': os.environ['YTCT_CHROMIUM']}
        context = pw.chromium.launch_persistent_context(str(temp / 'profile'), **options,
            headless=True, args=['--disable-extensions-except=' + str(ext), '--load-extension=' + str(ext),
                                '--disable-background-networking', '--no-first-run'])
        context.route('https://**/*', route)
        worker = context.service_workers[0] if context.service_workers else context.wait_for_event('serviceworker')
        origin = worker.url.split('/background.mjs')[0]
        cfg = {'profiles': [{'provider': 'llamacpp', 'label': 'Local model', 'id': 'local-test', 'model': 'demo', 'endpoint': endpoint}],
               'activeProfileId': 'local-test'}
        worker.evaluate('config => chrome.storage.local.set({llmConfig:config, settings:{cacheEnabled:true, autoCollect:true}})', cfg)
        browser = context.new_page()
        browser.set_default_timeout(5000)
        browser.on('pageerror', lambda error: print('Setup error:', str(error)[:400]))
        browser.on('console', lambda m: print(m.text[:200]) if m.type == 'error' else None)
        browser.goto(origin + '/mobile.html')
        browser.locator('#profiles input').first.check()
        browser.fill('#code', codes['pc'])
        browser.click('#save')
        try:
            browser.locator('#status').filter(has_text='Connected').wait_for(timeout=6500)
        except Exception:
            print(browser.locator('body').inner_text())
            raise
        print('Extension paired')
        phone = context.new_page()
        phone.set_viewport_size({'width': 390, 'height': 844})
        phone.on('pageerror', lambda e: errors.append(str(e)))
        phone.on('console', lambda m: print(m.text[:240]) if m.type == 'error' and '401' not in m.text else None)
        phone.set_default_timeout(12000)

        def shot(name):
            if os.getenv('YTCT_SHOTS'):
                folder = Path(os.environ['YTCT_SHOTS'])
                folder.mkdir(parents=True, exist_ok=True)
                phone.screenshot(path=str(folder / (name + '.png')))

        try:
            phone.goto(site)
            phone.wait_for_selector('#pin')
            shot('pair')
            phone.fill('#pin', codes['phone'])
            phone.click('#pairForm button')
            phone.wait_for_selector('#library')
            print('Site paired. Checking service worker')
            phone.evaluate('() => Promise.race([navigator.serviceWorker.ready.then(() => true),new Promise((_, reject)=>setTimeout(()=>reject(Error("SW not active")),4500))])')
            client = context.new_cdp_session(phone)
            manifest = client.send('Page.getAppManifest')
            assert not [e for e in manifest['errors'] if e.get('critical')], manifest['errors']
            assert json.loads(manifest['data'])['share_target']['action'] == '/share'
            print('Manifest parsed. Installability checks:', client.send('Page.getInstallabilityErrors'))
            phone.click('#prefs')
            phone.check('#defaultCaptions')
            shot('settings')
            phone.click('#preferences button.icon')
            phone.goto(site + '/share?text=Listen%20https%3A%2F%2Fyoutu.be%2Fexample1234%3Fsi%3Dxyz%26t%3D97')
            phone.wait_for_selector('#conversation')
            phone.wait_for_selector('#quick button:enabled')
            shot('share')
            phone.fill('#question', 'What instrument was that?')
            phone.click('#send')
            phone.wait_for_selector('.answer a[href^="#comment-"]')
            assert 'after the drums' not in phone.locator('.answer').inner_text()
            phone.locator('#status').filter(has_text='Answered').wait_for()
            assert sample in prompts[0][-1]['content'] and caption in prompts[0][-1]['content']
            assert 'Shared video position: 1:37' in prompts[0][-1]['content']
            assert 'si=xyz' not in prompts[0][-1]['content']
            shot('answer')
            phone.click('.answer a[href^="#comment-"]')
            assert sample in phone.locator('#comment blockquote').inner_text()
            shot('source')
            phone.click('#source button')
            phone.uncheck('#captions')
            phone.fill('#question', 'What about the drums?')
            phone.click('#send')
            phone.wait_for_selector('article:nth-child(2) .answer a')
            phone.close()
            browser.wait_for_timeout(1600)
            phone = context.new_page()
            phone.set_viewport_size({'width': 360, 'height': 750})
            phone.goto(site)
            phone.click('.recent')
            phone.wait_for_selector('article:nth-child(2) .answer a')
            assert caption not in prompts[1][-1]['content'] and sample in prompts[1][-1]['content']
            assert any('viewer heard' in m['content'] for m in prompts[1][:-1])
            phone.click('article:first-child .refs button')
            assert sample in phone.locator('#comment blockquote').inner_text()
            phone.click('#source button')
            assert phone.evaluate('document.documentElement.scrollWidth <= innerWidth')
            phone.click('#home')
            phone.click('#recent .icon')
            phone.click('#confirmAction')
            phone.wait_for_selector('#empty')
            saved = worker.evaluate("() => chrome.storage.local.get(['cacheIndex','askHistory','settings','llmConfig'])")
            assert not saved.get('cacheIndex') and not saved.get('askHistory') and saved['settings']['cacheEnabled']
            assert saved['llmConfig']['activeProfileId'] == 'local-test'
            assert not any(p.url.startswith('https://www.youtube.com/watch') for p in context.pages)
            assert not errors, errors
            print('Passed share, transcript, prompt, streaming, source, follow-up, closed client, history and desktop isolation')
        except Exception:
            if not phone.is_closed():
                print(phone.locator('body').inner_text()[:1400], errors)
                shot('failure')
            raise
        finally:
            context.close()


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as directory:
        server = ThreadingHTTPServer(('127.0.0.1', 0), Model)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        helper = subprocess.Popen(['node', '--input-type=module', '-e',
            "import {start} from './mobile/server.mjs';const s=await start({port:0,adminPort:0});console.log(s.adminHost,s.appHost);"],
            cwd=ROOT, stdout=subprocess.PIPE, text=True)
        try:
            admin, host = helper.stdout.readline().strip().split()
            exercise(Path(directory), admin, 'http://' + host, 'http://localhost:%s/v1' % server.server_port)
        finally:
            helper.terminate()
            helper.wait()
            server.shutdown()
