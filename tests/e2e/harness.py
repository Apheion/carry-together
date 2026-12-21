"""Shared setup: runs the real app from docs/ in headless Chrome with the fake Supabase."""
import json, pathlib, mimetypes
from playwright.async_api import async_playwright

ROOT = pathlib.Path(__file__).resolve().parents[2]
DOCS, HERE = ROOT / 'docs', pathlib.Path(__file__).resolve().parent
APP = 'https://app.test/'
SUPA = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/+esm'
CHROME = '/usr/bin/google-chrome'
# Fonts can't be fetched here, so map the app's fonts to local Inter.
FONT_CSS = "@font-face{font-family:Manrope;src:local('Inter Display Bold'),local('Inter Bold');font-weight:600 800}"

NATIVE_JS = """window.__native = {opened: [], shared: [], files: {}, back: null, exited: false, bars: [], ls: {}, pushPerm: 'prompt', pushAnswer: 'granted'};
// Mirrors Capacitor's injected native bridge: isNativePlatform, nativePromise, addListener. No registerPlugin.
window.Capacitor = {isNativePlatform: () => true, getPlatform: () => window.__platform || 'android', isPluginAvailable: n => n !== 'PushNotifications' || !window.__noPushPlugin,
  nativePromise: async (plugin, method, o) => {
    const k = plugin + '.' + method;
    if (k === 'Share.share') { __native.shared.push(o); return {}; }
    if (k === 'AppLauncher.openUrl') { __native.opened.push(o.url); return {completed: true}; }
    if (k === 'Filesystem.writeFile') { __native.files[o.path] = o.data; return {uri: 'file:///cache/' + o.path}; }
    if (k === 'SystemBars.setStyle') { __native.bars.push(o.style); return {}; }
    if (k === 'App.exitApp') { __native.exited = true; return {}; }
    if (k === 'PushNotifications.checkPermissions') return {receive: __native.pushPerm};
    if (k === 'PushNotifications.requestPermissions') { __native.pushPerm = __native.pushAnswer; return {receive: __native.pushPerm}; }
    if (k === 'PushNotifications.register') { setTimeout(() => (__native.ls['PushNotifications.registration'] || []).forEach(f => f({value: 'fcm-token-1'})), 10); return {}; }
    if (k === 'PushNotifications.unregister') { __native.unregistered = true; return {}; }
    throw new Error('Unhandled native call ' + k);
  },
  addListener: (plugin, ev, f) => { if (plugin === 'App' && ev === 'backButton') __native.back = f; (__native.ls[plugin + '.' + ev] ||= []).push(f); return 'cb1'; }
};"""

async def route(r):
    url = r.request.url
    if url.startswith(SUPA):
        return await r.fulfill(path=str(HERE / 'fake-supabase.js'), content_type='text/javascript')
    if url.startswith(APP):
        p = url[len(APP):].split('?')[0].split('#')[0] or 'index.html'
        f = DOCS / p
        if f.is_file():
            return await r.fulfill(path=str(f), content_type=mimetypes.guess_type(str(f))[0] or 'application/octet-stream')
        return await r.fulfill(status=404, body='not found')
    if 'fonts.googleapis.com' in url:
        return await r.fulfill(body=FONT_CSS, content_type='text/css')
    return await r.abort()

class App:
    """One browser page running the app as a given user."""
    def __init__(self, pw, browser, me=None, db=None, native=False, scale=1, sign_in_as=None):
        self.pw, self.browser, self.me, self.db, self.native, self.scale, self.sign_in_as = pw, browser, me, db, native, scale, sign_in_as
        self.errors = []

    async def open(self, hash='#home', query=''):
        self.ctx = await self.browser.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=self.scale, accept_downloads=True)
        await self.ctx.route('**/*', route)
        self.page = await self.ctx.new_page()
        self.page.on('pageerror', lambda e: self.errors.append('pageerror: ' + str(e)))
        self.page.on('console', lambda m: m.type == 'error' and self.errors.append('console: ' + m.text))
        fake = {'me': self.me, 'db': self.db or {}, 'signInAs': self.sign_in_as}
        await self.page.add_init_script(f'window.__FAKE = {json.dumps(fake)};')
        if self.native:
            await self.page.add_init_script(NATIVE_JS)
        if getattr(self, 'extra_js', None):
            await self.page.add_init_script(self.extra_js)
        await self.page.goto(APP + 'index.html' + query + hash)
        await self.page.wait_for_function("!document.querySelector('#screen').innerText.includes('Loading')")
        return self

    async def text(self, sel='#screen'):
        return await self.page.inner_text(sel)

    async def db_state(self):
        return await self.page.evaluate('window.__FAKE.db')

    async def toast(self):
        await self.page.wait_for_selector('#toast.on', timeout=3000)
        return await self.page.inner_text('#toast')

    async def close(self):
        await self.ctx.close()

# Browser with Web Push: a stand-in service worker and push manager, so the app's notification setup can run.
WEBPUSH_JS = """(() => {
  window.__push = {perm: 'default', answer: 'granted', subscribed: 0, unsubscribed: 0};
  const sub = {endpoint: 'https://push.example/abc', toJSON() { return {endpoint: this.endpoint, keys: {p256dh: 'k', auth: 'a'}}; }, unsubscribe: async () => { __push.unsubscribed++; __push.current = null; return true; }};
  const pm = {getSubscription: async () => __push.current || null, subscribe: async o => { __push.subscribed++; __push.key = o.applicationServerKey.length; __push.current = sub; return sub; }};
  const reg = {pushManager: pm};
  Object.defineProperty(navigator, 'serviceWorker', {value: {register: async u => { __push.sw = u; return reg; }, ready: Promise.resolve(reg), getRegistration: async () => reg}});
  window.PushManager = function () {};
  window.Notification = {get permission() { return __push.perm; }, requestPermission: async () => (__push.perm = __push.answer)};
})();"""
