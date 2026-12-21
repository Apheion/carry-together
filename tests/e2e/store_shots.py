"""Makes the Google Play store graphics from the real app with the sample family.
Run: python3 tests/e2e/store_shots.py  -> store/*.png"""
import asyncio, base64, pathlib
from playwright.async_api import async_playwright
from harness import App, CHROME, ROOT
from fixtures import family

OUT = ROOT / 'store'
SYM = (ROOT / 'docs' / 'icon.svg').read_text()

SHOTS = [
    # (file, user, hash, action, headline, subline)
    ('1-home', 'dana', '#home', None, "Everyone sees what Mom needs", "Asks, doses, money and updates in one place for everyone helping."),
    ('2-asks', 'dana', '#asks', None, "Ask once. Someone claims it.", "One-time favors and weekly commitments, with who's on each."),
    ('3-money', 'dana', '#money', None, "Shared costs, split fairly", "See who owes what, without the awkward texts."),
    ('4-pay', 'marcus', '#money', 'pay', "Pay back in one tap", "Venmo, PayPal or Cash App. No money passes through the app."),
    ('5-record', 'dana', '#record', None, "A record that holds up", "Hours, miles and costs, ready for a care agreement or Medicaid paperwork."),
]

FRAME = """<!doctype html><html><head><style>
@font-face{font-family:H;src:local('Inter Display Bold'),local('Inter Bold')}
*{margin:0;box-sizing:border-box}
body{width:1080px;height:1920px;background:#1E6B64;font-family:Inter,sans-serif;color:#fff;overflow:hidden;position:relative}
.cap{position:absolute;top:110px;left:90px;right:90px;text-align:center}
h1{font:800 76px/1.08 H,Inter,sans-serif;letter-spacing:-1.5px}
p{margin-top:26px;font:500 38px/1.35 Inter,sans-serif;color:#D6ECE8}
.ph{position:absolute;left:120px;top:540px;width:840px;height:1600px;border-radius:64px;background:#0F1718;padding:18px;box-shadow:0 30px 80px rgb(0 0 0/.35)}
.ph img{width:100%;border-radius:48px;display:block}
.arc{position:absolute;right:-140px;bottom:-160px;width:520px;opacity:.12}
</style></head><body><div class="cap"><h1>{h}</h1><p>{s}</p></div><div class="ph"><img src="data:image/png;base64,{img}"></div></body></html>"""

FEATURE = """<!doctype html><html><head><style>
@font-face{font-family:H;src:local('Inter Display Bold'),local('Inter Bold')}
*{margin:0;box-sizing:border-box}
body{width:1024px;height:500px;background:#1E6B64;font-family:Inter,sans-serif;color:#fff;overflow:hidden;display:flex;align-items:center;gap:56px;padding:0 80px;position:relative}
.icon{width:210px;height:210px;flex:none;filter:drop-shadow(0 14px 30px rgb(0 0 0/.25))}
.icon svg{width:100%;height:100%}
h1{font:800 78px/1 H,Inter,sans-serif;letter-spacing:-2px}
p{margin-top:22px;font:500 32px/1.3 Inter,sans-serif;color:#D6ECE8;max-width:560px}
.tag{display:inline-block;margin-top:26px;font:600 22px Inter,sans-serif;color:#1C2B2D;background:#F0B06A;border-radius:999px;padding:10px 22px}
</style></head><body><div class="icon">{sym}</div><div><h1>Carry Together</h1><p>Share the care of someone you love.</p><span class="tag">Asks · Shared costs · Updates · Records</span></div></body></html>"""

async def main():
    OUT.mkdir(exist_ok=True)
    async with async_playwright() as pw:
        br = await pw.chromium.launch(executable_path=CHROME)
        for name, user, hash, action, h, s in SHOTS:
            db = family()
            now = db['costs'][0]['created_at']
            today = __import__('datetime').date.today().isoformat()
            db['meds'] = [dict(id='m1', circle_id='c1', name='Lisinopril', dose='10 mg', times=['08:00', '20:00'], active=True,
                               created_by='dana', created_at=now, stopped_at=None)]
            db['doses'] = [dict(id='d1', circle_id='c1', med_id='m1', due_date=today, slot='08:00', given_by='marcus',
                                given_at=today + 'T08:05:00')]
            a = App(pw, br, me=user, db=db, scale=2)
            a.extra_js = "localStorage.setItem('ct-push','off');"   # store shots show the app, not the notification prompt
            await a.open(hash)
            p = a.page
            await p.set_viewport_size({'width': 402, 'height': 766})  # same shape as the frame's screen
            await p.wait_for_timeout(200)
            if action == 'pay':
                await p.click('[data-a=pay]'); await p.wait_for_selector('#scrim.on'); await p.wait_for_timeout(250)
            png = await p.screenshot()
            assert not a.errors, a.errors
            await a.close()
            page = await br.new_page(viewport={'width': 1080, 'height': 1920})
            await page.set_content(FRAME.replace('{h}', h).replace('{s}', s).replace('{img}', base64.b64encode(png).decode()))
            await page.wait_for_timeout(150)
            await page.screenshot(path=str(OUT / f'phone-{name}.png'))
            await page.close()
        page = await br.new_page(viewport={'width': 1024, 'height': 500})
        await page.set_content(FEATURE.replace('{sym}', SYM))
        await page.screenshot(path=str(OUT / 'feature-graphic.png'))
        await br.close()
    (OUT / 'icon-512.png').write_bytes((ROOT / 'assets' / 'play-store-icon-512.png').read_bytes())
    print('\n'.join(sorted(x.name for x in OUT.iterdir())))

asyncio.run(main())
