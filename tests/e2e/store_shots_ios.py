"""Makes the App Store screenshots from the real app with the sample family.
Run: python3 tests/e2e/store_shots_ios.py  -> store/ios/*.png"""
import asyncio, base64, pathlib
from playwright.async_api import async_playwright
from harness import App, CHROME, ROOT
from fixtures import family

OUT = ROOT / 'store' / 'ios'

SHOTS = [
    # (file, user, hash, action, headline, subline)
    ('1-home', 'dana', '#home', None, "Everyone sees what Mom needs", "Asks, time, money and updates in one place for everyone helping."),
    ('2-asks', 'dana', '#asks', None, "Ask once. Someone claims it.", "One-time favors and weekly commitments, with who's on each."),
    ('3-money', 'dana', '#money', None, "Shared costs, split fairly", "See who owes what, without the awkward texts."),
    ('4-pay', 'marcus', '#money', 'pay', "Pay back in one tap", "Venmo, PayPal or Cash App. No money passes through the app."),
    ('5-record', 'dana', '#record', None, "A record that holds up", "Hours, miles and costs, ready for a care agreement or Medicaid paperwork."),
]

W, H = 1320, 2868   # 6.9-inch iPhone; App Store Connect scales these down for the smaller sizes
FRAME = """<!doctype html><html><head><style>
@font-face{font-family:H;src:local('Inter Display Bold'),local('Inter Bold')}
*{margin:0;box-sizing:border-box}
body{width:1320px;height:2868px;background:#1E6B64;font-family:Inter,sans-serif;color:#fff;overflow:hidden;position:relative}
.cap{position:absolute;top:150px;left:100px;right:100px;text-align:center}
h1{font:800 98px/1.08 H,Inter,sans-serif;letter-spacing:-2px}
p{margin-top:34px;font:500 48px/1.35 Inter,sans-serif;color:#D6ECE8}
.ph{position:absolute;left:130px;top:640px;width:1060px;border-radius:84px;background:#0F1718;padding:22px;box-shadow:0 30px 80px rgb(0 0 0/.35)}
.ph img{width:100%;border-radius:62px;display:block}
</style></head><body><div class="cap"><h1>{h}</h1><p>{s}</p></div><div class="ph"><img src="data:image/png;base64,{img}"></div></body></html>"""

async def main():
    OUT.mkdir(parents=True, exist_ok=True)
    async with async_playwright() as pw:
        br = await pw.chromium.launch(executable_path=CHROME)
        for name, user, hash, action, h, s in SHOTS:
            db = family()
            a = App(pw, br, me=user, db=db, scale=3)
            a.extra_js = "localStorage.setItem('ct-push','off');"   # store shots show the app, not the notification prompt
            await a.open(hash)
            p = a.page
            await p.set_viewport_size({'width': 402, 'height': 800})
            await p.wait_for_timeout(200)
            if action == 'pay':
                await p.click('[data-a=pay]'); await p.wait_for_selector('#scrim.on'); await p.wait_for_timeout(250)
            png = await p.screenshot()
            assert not a.errors, a.errors
            await a.close()
            page = await br.new_page(viewport={'width': W, 'height': H})
            await page.set_content(FRAME.replace('{h}', h).replace('{s}', s).replace('{img}', base64.b64encode(png).decode()))
            await page.wait_for_timeout(150)
            await page.screenshot(path=str(OUT / f'iphone-{name}.png'))
            await page.close()
        await br.close()
    print('\n'.join(sorted(x.name for x in OUT.iterdir())))

asyncio.run(main())
