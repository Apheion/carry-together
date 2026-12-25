"""End-to-end checks of the Carry Together app, web and Android shell, against a fake backend.
Run: python3 tests/e2e/test_app.py"""
import asyncio, copy, sys, traceback
from playwright.async_api import async_playwright
from datetime import date, timedelta
from harness import App, CHROME, APP, DOCS, route, WEBPUSH_JS
from fixtures import family

RESULTS = []
def check(name, cond, detail=''):
    RESULTS.append((name, bool(cond), detail))

async def t_sign_in(pw, br, native):
    tag = 'android' if native else 'web'
    a = await App(pw, br, me=None, db={}, native=native, sign_in_as='newbie').open()
    p = a.page
    check(f'{tag}: sign-in screen shows', await p.is_visible('#em'))
    check(f'{tag}: paste-invite offered only in app', (await p.locator('[data-a=pasteinvite]').count() > 0) == native)
    await p.fill('#em', 'new@example.com'); await p.click('#sendlink')
    await p.wait_for_selector('#oc')
    check(f'{tag}: code screen after email', 'sign-in code' in (await a.text()))
    await p.fill('#oc', '999999'); await p.click('#f-code button')
    check(f'{tag}: wrong code explained', 'wrong or expired' in await a.toast())
    await p.fill('#oc', '123456'); await p.click('#f-code button')
    await p.wait_for_selector('#f-start')
    check(f'{tag}: right code signs in to Start screen', True)
    await p.fill('#sn', 'Dana'); await p.fill('#sc', 'Mom'); await p.click('#f-start button')
    await p.wait_for_selector('#sheet input[readonly]')
    link = await p.input_value('#sheet input[readonly]')
    check(f'{tag}: invite link after creating circle', '?invite=tok-' in link, link)
    if native:
        check('android: invite link points at public web app', link.startswith('https://apheion.github.io/carry-together/?invite='), link)
    errs = [e for e in a.errors if 'wrong or expired' not in e]  # expected: the wrong-code check above
    check(f'{tag}: no errors', not errs, errs)
    await a.close()

async def t_reviewer(pw, br):
    db = family()
    for m in db['members']:
        if m['user_id'] == 'dana': m['user_id'] = 'reviewer'
    for k in ['asks', 'costs', 'entries', 'updates', 'payments']:
        for r in db[k]:
            for f in ['created_by', 'paid_by', 'user_id', 'author', 'to_user', 'from_user', 'taken_by']:
                if r.get(f) == 'dana': r[f] = 'reviewer'
    a = await App(pw, br, me=None, db=db, native=True, sign_in_as='reviewer').open()
    p = a.page
    await p.fill('#em', 'Review@FieldVectorHQ.com'); await p.click('#sendlink')
    await p.wait_for_selector('#pw')
    check('reviewer email asks for a password, sends no code', not any(c[1] == 'otp' for c in await p.evaluate('window.__calls')))
    await p.fill('#pw', 'wrong'); await p.click('#sendlink')
    check('reviewer wrong password explained', 'not right' in await a.toast())
    await p.fill('#pw', 'test-review-pass'); await p.click('#sendlink')
    await p.wait_for_function("document.querySelector('#screen').innerText.includes('This week')")
    check('reviewer signs in to the sample family', 'Drive Mom to cardiology' in await a.text())
    errs = [e for e in a.errors if 'not right' not in e]
    check('reviewer: no errors', not errs, errs)
    await a.close()
    b = await App(pw, br, me=None, db={}).open()
    await b.page.fill('#em', 'someone@example.com'); await b.page.click('#sendlink'); await b.page.wait_for_selector('#oc')
    check('other emails still get a code, no password box', await b.page.locator('#pw').count() == 0)
    await b.close()

async def t_join_by_paste(pw, br):
    db = family(); db['invites'] = [dict(id='i1', circle_id='c1', token='tok-abc123', created_by='dana')]
    a = await App(pw, br, me='sam', db=db, native=True).open()
    p = a.page
    await p.wait_for_selector('#f-start')
    await p.click('[data-a=pasteinvite]')
    await p.fill('#pl', "Join me on Carry Together so we can share Mom's care: https://apheion.github.io/carry-together/?invite=tok-abc123")
    await p.click('#f-paste button')
    await p.wait_for_selector('#f-join')
    await p.fill('#jn', 'Sam'); await p.click('#f-join button')
    await p.wait_for_function("document.querySelector('#screen').innerText.includes('Waiting for approval')")
    st = await a.db_state()
    check('android: pasted invite joins as pending', any(m['user_id'] == 'sam' and m['status'] == 'pending' for m in st['members']))
    await p.click('[data-a=pasteinvite]') if await p.locator('[data-a=pasteinvite]').count() else None
    check('android: join flow no errors', not a.errors, a.errors)
    await a.close()
    # Caregiver approves
    db2 = st
    c = await App(pw, br, me='dana', db=db2).open()
    check('caregiver sees join request', 'Sam wants to join' in await c.text())
    await c.page.click('[data-a=approve]')
    check('approve works', 'can now see the circle' in await c.toast())
    check('approved member listed', 'Sam' in (await c.text()).split('This week')[0])
    await c.close()

async def t_caregiver(pw, br):
    a = await App(pw, br, me='dana', db=family()).open()
    p = a.page; home = await a.text()
    for s in ['This week', "Who's doing what", 'Drive Mom to cardiology', 'Latest update', 'Seen by Marcus']:
        check(f'home shows "{s}"', s in home)
    check('home balance: Marcus owes Dana', "Marcus' share to you" in home, home)
    # post an ask
    await p.click('a[href="#asks"]'); await p.click('[data-a=plan]'); await p.wait_for_selector('#f-ask')
    await p.fill('#at', 'Sit with Mom Friday evening'); await p.click('[data-day=pick]'); await p.fill('#ad', day(3)); await p.select_option('#ah', '18:00'); await p.click('#f-ask button.btn')
    await p.wait_for_selector('#sheet [data-a=sharelink]')
    check('ask posted: says so, and no message covers the question', 'Added to the week' in await a.text('#sheet') and await p.locator('#toast.on').count() == 0)
    check('share prompt after ask', await p.is_visible('#sheet [data-a=sharelink]'))
    await p.click('#sheet [data-a=close]')
    check('new ask listed', 'Sit with Mom Friday evening' in await a.text())
    # add a cost
    await p.click('nav a[href="#money"]'); await p.click('[data-a=cost]')
    await p.fill('#cn', 'Shower chair'); await p.fill('#ca', '45.99'); await p.click('#f-cost button.btn')
    check('cost added toast', 'Cost added' in await a.toast())
    money = await a.text()
    check('cost listed with amount', 'Shower chair' in money and '$45.99' in money, money[:400])
    # log time
    await p.click('nav a[href="#home"]'); await p.click('[data-a=log]')
    await p.fill('#lw', 'Grocery run'); await p.fill('#lh', '1.5'); await p.click('#f-log button.btn')
    check('time logged toast', 'Saved to your record' in await a.toast())
    # post update
    await p.click('[data-a=update]'); await p.fill('#ub', 'PT starts Monday.'); await p.click('#f-upd button.btn')
    check('update posted', 'PT starts Monday.' in await a.text())
    check('share prompt after update', await p.is_visible('#sheet [data-a=sharelink]'))
    await p.click('#sheet [data-a=close]')
    # record + export (web download)
    await p.click('nav a[href="#record"]')
    await p.wait_for_function("document.querySelector('#screen h1')?.innerText === 'Record'")
    rec = await a.text()
    check('record lists entries', 'Grocery run' in rec and 'Overnight stay after fall' in rec)
    async with p.expect_download() as dl:
        await p.click('[data-a=export]')
    d = await dl.value
    csvtxt = open(await d.path()).read()
    check('web CSV export downloads', d.suggested_filename.startswith('carry-together-dana-') and 'Grocery run' in csvtxt, d.suggested_filename)
    check('caregiver flow no errors', not a.errors, a.errors)
    await a.close()

async def t_sibling_pays(pw, br, native):
    tag = 'android' if native else 'web'
    db = family()
    a = await App(pw, br, me='marcus', db=db, native=native).open()
    p = a.page
    check(f'{tag} sibling: home shows what they owe', 'Your share to Dana' in await a.text())
    await p.click('nav a[href="#money"]'); await p.click('[data-a=pay]')
    v = p.locator('#sheet a[data-via="Venmo"]')
    href = await v.get_attribute('href')
    check(f'{tag} sibling: Venmo link prefilled', href.startswith('https://venmo.com/dana-r?txn=pay&amount='), href)
    if native:
        await v.click()
        await p.wait_for_function('window.__native.opened.length > 0')
        got = await p.evaluate('window.__native.opened[0]')
        check('android: Venmo opens via AppLauncher', got.replace('%27', "'") == href, got)
    else:
        async with p.context.expect_page() as newp:
            await v.click()
        await (await newp.value).close()
    check(f'{tag} sibling: payment marked sent', 'will confirm' in await a.toast())
    st = await a.db_state()
    check(f'{tag} sibling: payment row is "sent"', any(x['from_user'] == 'marcus' and x['status'] == 'sent' for x in st['payments']))
    check(f'{tag} sibling: no errors', not a.errors, a.errors)
    await a.close()
    # Dana confirms
    c = await App(pw, br, me='dana', db=st).open()
    await c.page.click('nav a[href="#money"]')
    check('caregiver sees "says they paid"', 'Marcus says' in await c.text() or 'Marcus' in await c.text())
    await c.page.click('[data-a=paid]')
    check('caregiver confirms payment', 'Marked paid' in await c.toast())
    st2 = await c.db_state()
    check('payment confirmed in record', any(x['from_user'] == 'marcus' and x['status'] == 'confirmed' for x in st2['payments']))
    await c.close()

async def t_claim(pw, br):
    a = await App(pw, br, me='jen', db=family()).open()
    p = a.page
    await p.click('[data-a=take][data-id=a1]')
    check('sibling claims ask', "You're doing it" in await a.toast())
    st = await a.db_state()
    check('ask now taken by Jen', next(x for x in st['asks'] if x['id'] == 'a1')['taken_by'] == 'jen')
    await a.close()

def day(n):
    return (date.today() + timedelta(days=n)).isoformat()

async def t_words(pw, br):
    """One word per idea: the wording review of Dec 25, 2026."""
    src = (DOCS / 'app.js').read_text()
    for w in ["can't make it on Thu", 'You owe', 'friendly reminder', 'Claim it', "'Helper", 'Medicaid', 'asked by', 'Remove for everyone', 'trustworthy', 'Nobody has this', 'cost split']:
        check(f'words: "{w}" is gone', w not in src)
    a = await App(pw, br, me='dana', db=family()).open(); p = a.page
    check('words: the hours comparison is off Home', 'Time spent helping' not in await a.text())
    await p.click('nav [data-r=record]'); await p.wait_for_selector('h1:text-is("Record")'); check('words: and on Record', 'Time spent helping' in await a.text())
    check('words: no errors', not a.errors, a.errors); await a.close()


async def t_week(pw, br):
    """The shared week: real days, claiming one week or all, giving one up, done and missed."""
    a = await App(pw, br, me='jen', db=family()).open(); p = a.page
    item = lambda ask, n: f'.week [data-a=turn][data-id={ask}][data-date="{day(n)}"].turnb'
    check('week: seven days shown', await p.locator('.week .day').count() == 7)
    check('week: open ask says it needs someone', 'Needs someone' in await p.inner_text(item('a1', 2)))
    check('week: weekly turn shows who has it, with the time', '5:00 pm' in await p.inner_text(item('a3', 4)) and 'Marcus' in await p.inner_text(item('a3', 4)))
    check('week: ask with no day is listed apart', 'Pick up prescriptions' in (await a.text()).split('Other tasks that need someone')[1])
    # Jen can't make this week's call: only that day opens up
    await p.click(item('a4', 1)); check('week: detail names me', "You're doing it" in await a.text('#sheet'))
    check('week: a future turn has no Done button', await p.locator('#sheet [data-a=turndone]').count() == 0)
    await p.click('#sheet [data-a=drop]'); await p.wait_for_selector('#sheet [data-a=sharelink]')
    check('week: giving one up offers to text the circle', 'cover for me' in await p.get_attribute('#sheet [data-a=sharelink]', 'data-text'))
    await p.click('#sheet [data-a=close]')
    g = (await a.db_state())['gaps']; check('gap alert: the circle is told who, what and which day', len(g) == 1 and g[0]['ask_id'] == 'a4' and g[0]['on_date'] == day(1) and g[0]['person'] == 'jen' and not g[0]['every_week'], g)
    check('week: that day now needs someone', 'Needs someone' in await p.inner_text(item('a4', 1)))
    await p.click('[data-a=week][data-n="1"]')
    check('week: the week after is still hers', 'You' in await p.inner_text(item('a4', 8)))
    await p.click('[data-a=week][data-n="-1"]')
    check('week: helpers can\'t change what others added', await p.locator('#sheet [data-a=editask]').count() == 0)
    st = await a.db_state(); check('week: no errors (helper)', not a.errors, a.errors); await a.close()
    # Marcus covers just that one
    m = await App(pw, br, me='marcus', db=st).open(); p = m.page
    await p.click('.week .ghost[data-id=a4]'); check('week: no "every week" offer while Jen has it', await p.locator('#sheet [data-a=takeall]').count() == 0)
    await p.click('#sheet [data-a=takeone]'); check('week: took one', "You're doing it" in await m.toast())
    s = await m.db_state(); check('week: Jen keeps the weekly spot', next(x for x in s['asks'] if x['id'] == 'a4')['taken_by'] == 'jen')
    check('week: only that day is Marcus', [t['user_id'] for t in s['turns'] if t['ask_id'] == 'a4' and t['on_date'] == day(1)] == ['marcus'])
    await p.click('nav a[href="#asks"]'); await p.wait_for_function("document.querySelector('#screen h1')?.innerText === 'To do'")
    t = await m.text(); check('week: a missed week counts against the total', 'done 4 of the last 5' in t, t); await m.close()
    # Dana's visit is today: done logs time on that day and marks it
    d = await App(pw, br, me='dana', db=s).open(); p = d.page
    await p.click('.week [data-a=turndone][data-id=a6]'); await p.fill('#lh', '3'); await p.click('#f-log button.btn')
    check('week: done logs time', 'Saved to your record' in await d.toast())
    check('week: today shows done', 'Done by you' in await p.inner_text(item('a6', 0)))
    # Add one already assigned, weekly, from an empty day
    await p.click(f'.week .none[data-date="{day(3)}"]'); check('week: tapping a day fills it in', await p.input_value('#ad') == day(3))
    await p.fill('#at', 'Groceries'); await p.click('#f-ask [data-every="1"]'); await p.select_option('#aw', 'jen'); await p.click('#f-ask button.btn:not([type=button])')
    check('week: assigned from the start', 'Added to the week' in await d.toast())
    s = await d.db_state(); g = next(x for x in s['asks'] if x['title'] == 'Groceries')
    check('week: saved with day, repeat and person', g['on_date'] == day(3) and g['weekly'] and g['taken_by'] == 'jen' and g['taken_from'] == day(3) and g['when_text'].startswith('Every ') and g['when_text'].endswith('day'), g)
    # An organizer opens up someone else's turn, changes and removes things
    before = await d.db_state()
    await p.click(item('a5', 5)); t = await d.text('#sheet'); check('week: organizer can open up another person\'s turn, in words that fit', 'Take Marcus off' in t and "Marcus can't" not in t)
    # Taking over from someone: just that day, and no "needs someone" alert goes out
    n = len((await d.db_state())['gaps']); await p.click('#sheet [data-a=swap]'); check("swap: says it's yours", "You're doing it" in await d.toast())
    s = await d.db_state(); a5 = next(x for x in s['asks'] if x['id'] == 'a5')
    check('swap: Dana has it and nobody was asked to cover', (a5['taken_by'] == 'dana' or [t['user_id'] for t in s['turns'] if t['ask_id'] == 'a5' and t['on_date'] == day(5)] == ['dana']) and len(s['gaps']) == n, (a5, s['turns'], s['gaps']))
    await p.click(item('a5', 5)); check('swap: not offered on your own', await p.locator('#sheet [data-a=swap]').count() == 0); await p.keyboard.press('Escape')
    w = await App(pw, br, me='dana', db=family()).open(); await w.page.click(item('a4', 1)); await w.page.click('#sheet [data-a=swap]'); await w.toast(); ws = await w.db_state()
    check('swap: a repeating one changes hands for that day only', next(x for x in ws['asks'] if x['id'] == 'a4')['taken_by'] == 'jen' and [t['user_id'] for t in ws['turns'] if t['ask_id'] == 'a4' and t['on_date'] == day(1)] == ['dana'])
    await w.page.click(item('a4', 1)); check('swap: no errors', not w.errors, w.errors); await w.close()
    h = await App(pw, br, me='marcus', db=family()).open(); await h.page.click(item('a4', 1)); check('swap: only organizers can take over', await h.page.locator('#sheet [data-a=swap]').count() == 0); await h.close()
    await d.close(); d = await App(pw, br, me='dana', db=before).open(); p = d.page; await p.click(item('a5', 5))
    await p.click('#sheet [data-a=editask]'); check('week: change keeps the person', await p.input_value('#aw') == 'marcus')
    await p.fill('#ad', day(6)); await p.click('#f-ask button.btn:not([type=button])'); await p.wait_for_selector(item('a5', 6))
    check('week: moved to the new day', await p.locator(item('a5', 5)).count() == 0)
    await p.click(item('a3', 4)); await p.click('#sheet [data-a=askend]'); await p.click('#sheet [data-a=endask]'); await d.toast()
    await p.wait_for_function(f"!document.querySelector('.week').innerText.includes('Dinner with Mom')")
    await p.click('[data-a=week][data-n="-1"]'); check('week: stopped repeat keeps finished weeks', 'Done by Marcus' in await p.inner_text(item('a3', -3)))
    await p.click('[data-a=week][data-n="1"]')
    check('week: no errors (organizer)', not d.errors, d.errors)
    # Marking done without logging time
    n = len((await d.db_state())['entries']); await p.click('.week .head [data-a=plan]'); await p.fill('#at', 'Mail'); await p.select_option('#aw', 'dana'); await p.click('#f-ask button.btn:not([type=button])'); await d.toast()
    await p.locator('.week .row', has_text='Mail').locator('[data-a=finish]').click(); await p.click('#sheet [data-a=justdone]'); await p.wait_for_timeout(200); s = await d.db_state()
    check('week: today is the default day, and done works without logging time', len(s['entries']) == n and next(x for x in s['asks'] if x['title'] == 'Mail')['done_at'] and next(x for x in s['asks'] if x['title'] == 'Mail')['on_date'] == day(0))
    await p.click('.week .head [data-a=plan]'); await p.click('[data-day=""]'); check('week: Any day hides the time', not await p.is_visible('#ah')); await p.keyboard.press('Escape')
    await p.click('.week .head [data-a=plan]'); o = await p.locator('#ah option').all_inner_texts()
    check('week: times are a plain list, morning first, in words', o[:2] == ['No set time', '6:00 am (morning)'] and '3:00 pm (afternoon)' in o and len(o) == 49, o[:4]); await p.keyboard.press('Escape')
    # A time without a day is refused with a message
    await p.click('.week .head [data-a=plan]'); await p.fill('#at', 'x'); await p.click('[data-day=pick]'); await p.select_option('#ah', '09:00'); await p.fill('#ad', ''); await p.click('#f-ask button.btn:not([type=button])')
    check('week: a time needs a day', 'Pick a day' in await d.toast()); await p.keyboard.press('Escape')
    await d.close()
    # A missed turn asks what happened
    f = family(); f['turns'] = [x for x in f['turns'] if not (x['ask_id'] == 'a6' and x['on_date'] == day(-7))]
    d = await App(pw, br, me='dana', db=f).open(); check('week: asks about an unmarked turn', 'Did you do this?' in await d.text())
    await d.page.click('.warm [data-a=drop]'); await d.toast(); check('gap alert: none for a past day', not (await d.db_state())['gaps']); check('week: "No" clears it without texting anyone', 'Did you do' not in await d.text() and not await d.page.is_visible('#sheet')); await d.close()
    # Two circles: switching is on Home; opening a form doesn't pop up the keyboard
    f = family(); f['circles'].append(dict(id='c2', care_for='Archie')); f['members'].append(dict(f['members'][0], circle_id='c2'))
    d = await App(pw, br, me='dana', db=f).open(); p = d.page
    await p.click('.week .head [data-a=plan]'); check('forms: no box is focused on opening, so no keyboard', await p.evaluate("document.activeElement.id") == 'sheet'); await p.keyboard.press('Escape')
    await p.click('[data-a=circles]'); await p.click('#sheet [data-a=switch][data-id=c2]'); await p.wait_for_function("document.querySelector('#screen').innerText.includes('Caring for Archie')")
    check('circles: switched from Home', True); await d.close()
    # An odd time saved earlier survives a change to something else
    f = family(); f['asks'][0]['at_time'] = '02:56'; d = await App(pw, br, me='dana', db=f).open(); await d.page.click('.week .turnb[data-id=a1]'); await d.page.click('#sheet [data-a=editask]')
    await d.page.fill('#at', 'Cardiology'); await d.page.click('#f-ask button.btn:not([type=button])'); await d.toast()
    check('week: an odd saved time is kept', next(x for x in (await d.db_state())['asks'] if x['id'] == 'a1')['at_time'] == '02:56'); await d.close()
    # Older asks with only typed text still work and can be given a day
    f = family(); f['asks'] = [dict(id='old', circle_id='c1', title='Sunday dinner', when_text='Sundays 5pm', weekly=True, created_by='dana', taken_by='marcus', done_at=None, kept=2, due=2, created_at='2026-12-01T00:00:00Z')]
    d = await App(pw, br, me='dana', db=f).open('#asks'); check('week: older weekly ask keeps its text', 'Sundays 5pm' in await d.text())
    await d.page.click('[data-a=editask]'); await d.page.click(f'[data-day="{day(1)}"]'); await d.page.click('#f-ask button.btn:not([type=button])'); await d.toast()
    o = (await d.db_state())['asks'][0]; check('week: older ask given a day', o['on_date'] == day(1) and o['taken_by'] == 'marcus'); await d.close()

async def t_refills(pw, br):
    """Refill reminders: add, week, pick up (next one counts from that day), missed, change, remove."""
    f = family(); base = dict(circle_id='c1', weekly=False, created_by='dana', done_at=None, created_at='2026-01-01T00:00:00Z', refill_days=30)
    f['asks'] += [dict(base, id='r1', title='Morning pills', on_date=day(-2), taken_by='jen'), dict(base, id='r2', title='Refill 2', on_date=day(20), taken_by=None)]
    d = await App(pw, br, me='dana', db=f).open(); p = d.page; t = await d.text()
    ask = lambda s, **k: next(x for x in s['asks'] if all(x.get(a) == b for a, b in k.items()))
    check('refill: a missed one shows to everyone on Home', 'Refill not picked up yet' in t and 'Morning pills' in t)
    check('refill: one weeks away stays off Home', 'Refill 2' not in t)
    # Dana picks up Jen's, a day ago
    await p.click('.warm [data-a=pickup]'); check('refill: says when the next is due', '30 days later' in await d.text('#sheet'))
    await p.fill('#pd', day(-1)); shown = await p.inner_text('#pn'); await p.click('#f-pickup button.btn'); msg = await d.toast()
    s = await d.db_state(); n = ask(s, refill_of='r1'); o = ask(s, id='r1')
    check('refill: next counts from the day picked up', n['on_date'] == day(29) and shown in msg, (n, shown, msg))
    check('refill: usual person keeps the next one', n['taken_by'] == 'jen' and o['taken_by'] == 'dana' and o['picked_up_on'] == day(-1), (n, o))
    check('refill: missed card clears', 'not picked up yet' not in await d.text())
    # Add from the normal Add form
    await p.click('.week .head [data-a=plan]'); await p.click('#sheet [data-a=refill]')
    check('refill: asks to leave the medicine name out', "leave out the medicine's name" in await d.text('#sheet'))
    await p.fill('#rt', 'Refill 3'); await p.fill('#rd', day(3)); await p.click('[data-lasts=""]'); await p.fill('#rn', '28'); await p.select_option('#rw', 'dana'); await p.click('#f-refill button.btn')
    check('refill: added', 'Refill reminder added' in await d.toast())
    a = ask(await d.db_state(), title='Refill 3'); check('refill: saved with day, length and person', a['on_date'] == day(3) and a['refill_days'] == 28 and a['taken_by'] == 'dana' and not a['weekly'], a)
    row = p.locator('.week .row', has_text='Refill 3'); check('refill: on the week, and can be picked up early', await row.locator('[data-a=pickup]').count() == 1)
    # To do list, change, remove
    await p.click('nav [data-r=asks]'); await p.wait_for_selector('h1:text-is("To do")'); t = await d.text(); sec = t.split('Refills')[1]
    check('refill: To do lists them apart, once each', 'Refill 2' in sec and 'needs someone' in sec and t.count('Refill 2') == 1 and t.count('Refill 3') == 1, t)
    await p.click('.turnb[data-id=r2]'); await p.click('#sheet [data-a=editask]'); check('refill: Change opens the refill form', await p.input_value('#rn') == '30')
    await p.click('[data-lasts="90"]'); await p.click('#f-refill button.btn'); await d.toast(); check('refill: changed', ask(await d.db_state(), id='r2')['refill_days'] == 90)
    await p.click('.turnb[data-id=r2]'); await p.click('#sheet [data-a=askend]'); await p.click('[data-a=endask]'); await p.wait_for_function("!document.querySelector('#screen').innerText.includes('Refill 2')")
    s = await d.db_state(); check('refill: removing one adds no next', not [x for x in s['asks'] if x.get('refill_of') == 'r2'])
    await p.click('nav [data-r=record]'); await p.wait_for_selector('h1:text-is("Record")'); check('refill: pickup is in the record', 'Picked up: Morning pills' in await d.text())
    check('refill: no errors', not d.errors, d.errors); await d.close()
    # The usual person isn't also asked "Did these happen?"; a helper can claim an open one
    f['asks'][-1]['on_date'] = day(-1); j = await App(pw, br, me='jen', db=f).open(); t = await j.text()
    check('refill: missed ones ask once, not twice', 'Refills not picked up yet' in t and 'Did you do' not in t, t)
    await j.page.click('.warm [data-a=take]'); await j.toast(); check('refill: a helper can claim a missed one', ask(await j.db_state(), id='r2')['taken_by'] == 'jen'); await j.close()

async def t_push_fails(pw, br):
    a = App(pw, br, me='dana', db=family(), native=True); a.extra_js = "window.__pushFails = true;"; await a.open(); p = a.page
    await p.click('[data-a=pushon]'); await p.wait_for_function("document.querySelector('#toast').textContent.includes(\"couldn't be turned on\")")
    await p.click('[data-a=settings]'); t = await a.text('#sheet')
    check('push: a phone that fails to register shows Off, not On', 'wait for a text' in t and await p.locator('#sheet [data-a=pushoff]').count() == 0, t); await a.close()

async def t_circles(pw, br):
    """Two circles: names and information always change together, and an alert opens the circle it's about."""
    def two():
        f=family(); f['circles'].append(dict(id='c2',care_for='Archie'))
        m = lambda u, n, r, s='active': dict(circle_id='c2',user_id=u,display_name=n,role=r,status=s,joined_at='2026-01-01T00:00:00Z',pay_handles={})
        f['members']+=[m('bekah','Bekah','caregiver'),m('dana','Dana','sibling')]
        f['asks'].append(dict(id='z1',circle_id='c2',title='Walk Archie',on_date=None,weekly=False,created_by='bekah',taken_by=None,done_at=None,kept=0,due=0,created_at='2026-01-01T00:00:00Z'))
        f['costs'].append(dict(id='zc',circle_id='c2',name='Vet bill',amount_cents=5000,paid_by='bekah',spent_on='2026-12-01',created_at='2026-12-01T00:00:00Z'))
        return f
    pick = lambda p: p.evaluate("()=>{document.querySelector('[data-a=circles]').click(); document.querySelector('#sheet [data-a=switch][data-id=c2]').click();}")
    async def tab(a, r): await a.page.evaluate(f"location.hash='#{r}'"); await a.page.wait_for_timeout(200); return await a.text()
    archie = lambda t: 'Caring for Archie' in t and 'Walk Archie' in t and 'porch' not in t
    mom = lambda t: 'Caring for Mom' in t and 'porch' in t and 'Walk Archie' not in t
    a = await App(pw, br, me='dana', db=two()).open(); p = a.page
    await pick(p); check('circles: says which one is showing', 'Now showing Archie' in await a.toast()); check('circles: To do switched', archie(await tab(a, 'asks'))); t = await tab(a, 'money'); check('circles: Money switched', 'Vet bill' in t and 'Pharmacy' not in t)
    await tab(a, 'home'); await p.click('.week .head [data-a=plan]'); await p.fill('#at', 'Brush Archie'); await p.click('#f-ask button.btn:not([type=button])'); await p.wait_for_timeout(300)
    check('circles: a new item goes to the circle showing', [x['circle_id'] for x in (await a.db_state())['asks'] if x['title'] == 'Brush Archie'] == ['c2']); await p.keyboard.press('Escape')
    await p.reload(); await p.wait_for_selector('.week'); check('circles: remembered after a restart', 'Caring for Archie' in await a.text())
    await p.click('[data-a=settings]'); await p.click('#sheet [data-a=switch][data-id=c1]'); await a.toast(); check('circles: back from Settings', mom(await tab(a, 'asks'))); check('circles: no errors', not a.errors, a.errors); await a.close()
    a = await App(pw, br, me='dana', db=two()).open(); p = a.page   # signal drops during the switch
    await p.evaluate("()=>{const db=window.__FAKE.db; let v=db.costs; window.__fail=true; Object.defineProperty(db,'costs',{get(){ if(window.__fail) throw new Error('Failed to fetch'); return v; },set(x){v=x}}); }")
    await pick(p); check('circles: a failed switch says so', 'No connection' in await a.toast()); await p.evaluate('window.__fail=false'); await p.keyboard.press('Escape'); check('circles: a failed switch stays on the old circle', mom(await tab(a, 'asks')))
    await tab(a, 'home'); await pick(p); await p.wait_for_timeout(300); check('circles: trying again works', archie(await tab(a, 'asks'))); await a.close()
    a = await App(pw, br, me='dana', db=two()).open(); await a.page.evaluate("document.dispatchEvent(new Event('visibilitychange'))"); await pick(a.page); await a.page.wait_for_timeout(400); check('circles: a refresh during the switch changes nothing', archie(await tab(a, 'asks'))); await a.close()
    a = await App(pw, br, me='dana', db=two(), native=True).open(); p = a.page
    send = lambda c: p.evaluate(f"__native.ls['PushNotifications.pushNotificationActionPerformed'].forEach(f => f({{notification: {{data: {{tab: 'asks', circle: '{c}'}}}}}}))")
    await send('c2'); await p.wait_for_timeout(400); check('circles: tapping an alert opens its circle', archie(await a.text()), await a.text()); await send('gone'); await p.wait_for_timeout(300); check('circles: an alert from a circle you left changes nothing', archie(await a.text())); await a.close()
    a = await App(pw, br, me='dana', db=two()).open('#asks', '?circle=c2'); check('circles: a web alert opens its circle', archie(await a.text()) and 'circle=' not in a.page.url, a.page.url); await a.close()

async def t_new_circle(pw, br):
    """Someone already in a circle starts another: it's empty, separate, and offers an invite."""
    a = await App(pw, br, me='jen', db=family()).open(); p = a.page
    await p.click('[data-a=settings]'); await p.click('#sheet [data-a=newcircle]'); check('new circle: name filled in', await p.input_value('#nn') == 'Jen')
    await p.fill('#nc', 'the kids'); await p.click('#f-newcircle button.btn'); await p.wait_for_selector('#sheet input[readonly]')
    t = await a.text('#sheet'); check('new circle: offers an invite, worded right', "the kids' circle" in t and "kids's" not in t, t)
    s = await a.db_state(); c = next(x for x in s['circles'] if x['care_for'] == 'the kids'); ms = [m for m in s['members'] if m['circle_id'] == c['id']]
    check('new circle: only its creator, as organizer', [(m['user_id'], m['role']) for m in ms] == [('jen', 'caregiver')], ms); check('new circle: the invite is for it', s['invites'][-1]['circle_id'] == c['id'])
    await p.click('#sheet [data-a=close]'); t = await a.text(); check('new circle: showing, with nothing from the old one', 'Caring for the kids' in t and 'cardiology' not in t and 'Marcus' not in t, t)
    await p.click('[data-a=circles]'); check('new circle: can switch back or start another', await p.locator('#sheet [data-a=switch]').count() == 2 and await p.locator('#sheet [data-a=newcircle]').count() == 1)
    await p.click('#sheet [data-a=switch][data-id=c1]'); await p.wait_for_function("document.querySelector('#screen').innerText.includes('Caring for Mom')"); check('new circle: no errors', not a.errors, a.errors)
    await p.set_viewport_size({'width': 360, 'height': 700}); await p.click('[data-a=settings]'); check('new circle: Settings fits a small phone', await p.evaluate("document.querySelector('#sheet').scrollWidth <= document.querySelector('#sheet').clientWidth")); await a.close()

async def t_two_weeks(pw, br):
    """Every 2 weeks: add, change an existing one-time item, claim one or all, and no off weeks."""
    f = family(); f['asks'] = [dict(id='ap', circle_id='c1', title='Appointment', when_text='x', on_date=day(6), at_time='11:30', weekly=False, created_by='dana', taken_by=None, done_at=None, kept=0, due=0, created_at='2026-01-01T00:00:00Z')]; f['turns'] = []
    a = await App(pw, br, me='dana', db=f).open(); p = a.page; item = lambda n: p.locator(f'.week .turnb[data-id=ap][data-date="{day(n)}"]')
    await item(6).click(); await p.click('#sheet [data-a=editask]'); await p.click('[data-every="2"]'); await p.click('#f-ask button.btn:not([type=button])'); await a.toast()
    r = next(x for x in (await a.db_state())['asks'] if x['id'] == 'ap'); check('two weeks: a one-time item can become every 2 weeks', r['weekly'] and r['every_weeks'] == 2 and r['when_text'].startswith('Every other ') and r['on_date'] == day(6), r)
    n = [await item(6).count()]
    for k in (13, 20):
        await p.click('[data-a=week][data-n="1"]'); n.append(await item(k).count())
    check('two weeks: shows, skips a week, shows again', n == [1, 0, 1], n)
    await item(20).click(); t = await a.text('#sheet'); check('two weeks: worded right', 'every 2 weeks' in t and "I'll do it every other " in t, t)
    await p.click('#sheet [data-a=takeall]'); check('two weeks: can be taken every time', "You're doing it every time" in await a.toast())
    await p.click('nav [data-r=asks]'); await p.wait_for_selector('h1:text-is("To do")'); check('two weeks: To do says every other', 'Every other ' in await a.text()); check('two weeks: no errors', not a.errors, a.errors)
    await p.set_viewport_size({'width': 360, 'height': 700}); await p.click('[data-a=plan]'); check('two weeks: choices fit a small phone', await p.evaluate("[...document.querySelectorAll('[data-every]')].every(b => b.scrollWidth <= b.clientWidth + 1)"))
    await a.close()

async def t_tour(pw, br):
    """Welcome screens: once per person, off for good however they're closed, back on request."""
    saved = "window.__calls.filter(c => c[1] == 'updateUser').length"
    a = App(pw, br, me='dana', db=family()); a.tour = True; await a.open(); p = a.page
    check('tour: opens the first time', 'See who' in await a.text('#sheet') and '1 of 3' in await a.text('#sheet'))
    await p.click('#sheet .tourpic'); check('tour: second screen', 'Add what needs doing' in await a.text('#sheet'))
    await p.click('#sheet .btn[data-a=tour]'); t = await a.text('#sheet'); check('tour: organizer is offered the invite', 'Bring in your people' in t and 'Invite someone now' in t)
    check('tour: not marked seen before the end', await p.evaluate(saved) == 0)
    await p.click('#sheet .btn[data-a=close]'); check('tour: finishing turns it off for the account', await p.evaluate(saved) == 1 and not await p.is_visible('#sheet'))
    await p.reload(); await p.wait_for_selector('.week'); await p.wait_for_timeout(200); check('tour: does not come back', not await p.is_visible('#sheet'))
    await p.click('[data-a=settings]'); await p.click('#sheet [data-a=howto]'); check('tour: How this works opens it again', '1 of 3' in await a.text('#sheet') and "Don't show" not in await a.text('#sheet'))
    await p.keyboard.press('Escape'); check('tour: no errors', not a.errors, a.errors); await a.close()
    for how, act in (("Don't show this again", lambda p: p.click('#sheet .link[data-a=close]')), ('tapping outside', lambda p: p.mouse.click(195, 30)), ('Escape', lambda p: p.keyboard.press('Escape'))):
        b = App(pw, br, me='jen', db=family()); b.tour = True; await b.open(); await act(b.page)
        await b.page.wait_for_timeout(100); check(f'tour: {how} turns it off', await b.page.evaluate(saved) == 1 and not await b.page.is_visible('#sheet')); await b.close()
    n = App(pw, br, me='new', db={}); n.tour = True; await n.open(); await n.page.fill('#sn', 'Pat'); await n.page.fill('#sc', 'Dad'); await n.page.click('#f-start button.btn'); await n.page.wait_for_selector('#sheet [data-a=tour]')
    check('tour: a new organizer sees it, not the invite on top', '1 of 3' in await n.text('#sheet')); await n.page.click('#sheet [data-a=tour]'); await n.page.click('#sheet .btn[data-a=tour]'); await n.page.click('#sheet [data-a=tourinvite]')
    await n.page.wait_for_selector('#sheet [data-a=sharelink]'); check('tour: leads into the invite', True); await n.close()

async def t_refresh(pw, br):
    """An open screen picks up what others add, but never while a form is open."""
    a = await App(pw, br, me='jen', db=family()).open(); p = a.page
    add = "window.__FAKE.db.asks.push({...window.__FAKE.db.asks[0], id: '%s', title: '%s'})"
    wake = "document.dispatchEvent(new Event('visibilitychange'))"
    await p.evaluate(add % ('n1', 'New from Dana')); await p.evaluate(wake); await p.wait_for_timeout(300)
    check('refresh: new item appears by itself', 'New from Dana' in await a.text())
    await p.click('.week .head [data-a=plan]'); await p.fill('#at', 'half typed'); await p.evaluate(add % ('n2', 'Second one')); await p.evaluate(wake); await p.wait_for_timeout(300)
    check('refresh: an open form is left alone', await p.input_value('#at') == 'half typed' and 'Second one' not in await a.text())
    await p.keyboard.press('Escape'); await p.evaluate(wake); await p.wait_for_timeout(300); check('refresh: catches up after the form closes', 'Second one' in await a.text())
    await p.set_viewport_size({'width': 360, 'height': 780}); await p.wait_for_timeout(100)
    check('week: Details sits beside the item on a narrow phone', await p.evaluate("(() => { const b = document.querySelector('.week .more'), t = b.parentElement.querySelector('.turnb'); return Math.abs((b.getBoundingClientRect().top + b.getBoundingClientRect().bottom) / 2 - (t.getBoundingClientRect().top + t.getBoundingClientRect().bottom) / 2) < 8; })()"))
    check('refresh: no errors', not a.errors, a.errors); await a.close()

async def t_organizers(pw, br):
    a = await App(pw, br, me='dana', db=family()).open(); p = a.page
    await p.click('[data-a=settings]'); await p.click('#sheet [data-a=person][data-id=dana]')
    check('organizers: only one can\'t step down or leave', await p.locator('#sheet [data-a=askstep], #sheet [data-a=askleave]').count() == 0)
    await p.click('#sheet [data-a=settings]'); await p.click('#sheet [data-a=person][data-id=marcus]'); await p.click('#sheet [data-a=askorg][data-id=marcus]'); await p.click('#sheet [data-a=setorg]')
    check('organizers: Marcus added', 'Marcus is now an organizer' in await a.toast())
    await p.click('[data-a=settings]'); await p.click('#sheet [data-a=person][data-id=marcus]'); check('organizers: equals can\'t remove each other', await p.locator('#sheet [data-a=askremove][data-id=marcus]').count() == 0)
    await p.click('#sheet [data-a=settings]'); await p.click('#sheet [data-a=person][data-id=dana]'); await p.click('#sheet [data-a=askstep]'); await p.click('#sheet [data-a=setorg]'); await a.toast(); await p.wait_for_timeout(200)
    await p.click('[data-a=settings]'); check('organizers: stepped down to helper', await p.locator('#sheet [data-a=person]').count() == 1)
    check('organizers: no errors', not a.errors, a.errors); await a.close()

async def t_android_extras(pw, br):
    a = await App(pw, br, me='dana', db=family(), native=True).open()
    p = a.page
    await p.click('[data-a=invite]'); await p.wait_for_selector('#sheet [data-a=sharelink]')
    await p.click('#sheet [data-a=sharelink]')
    await p.wait_for_function('window.__native.shared.length > 0')
    sh = await p.evaluate('window.__native.shared[0]')
    check('android: invite uses native share sheet', 'apheion.github.io/carry-together/?invite=' in sh.get('text', ''), sh)
    # back button closes a sheet, then navigates back
    await p.click('[data-a=settings]'); await p.wait_for_selector('#scrim.on')
    await p.evaluate('window.__native.back({canGoBack: true})')
    check('android: back closes open sheet', not await p.is_visible('#scrim.on'))
    await p.click('nav a[href="#money"]')
    await p.evaluate('window.__native.back({canGoBack: true})')
    await p.wait_for_timeout(300)
    check('android: back returns to previous screen', 'This week' in await a.text())
    await p.click('[data-a=settings]'); await p.wait_for_selector('#scrim.on'); await p.click('#sheet [data-a=close]')
    await p.click('nav a[href="#home"]')
    await p.evaluate('window.__native.back({canGoBack: true})')
    check('android: back on Home exits even with history (no extra press)', await p.evaluate('window.__native.exited'))
    # export via share
    await p.click('nav a[href="#record"]'); await p.click('[data-a=export]')
    await p.wait_for_function('window.__native.shared.length > 1')
    sh2 = await p.evaluate('window.__native.shared[1]')
    files = await p.evaluate('window.__native.files')
    check('android: CSV export shared as file', sh2.get('files', [''])[0].startswith('file:///cache/carry-together-dana-') and any('Overnight stay' in v for v in files.values()), sh2)
    # settings: privacy link and delete request go out through the system
    await p.click('nav a[href="#home"]'); await p.click('[data-a=settings]')
    await p.click('#sheet a[href$="privacy.html"]')
    await p.click('#sheet [data-a=askdelete]'); await p.click('#sheet a[href$="delete-account.html"]')
    await p.wait_for_function('window.__native.opened.length >= 2')
    op = await p.evaluate('window.__native.opened')
    check('android: privacy policy opens in browser', op[0] == 'https://apheion.github.io/carry-together/privacy.html', op)
    check('android: deletion details open in browser', op[1] == 'https://apheion.github.io/carry-together/delete-account.html', op[1][:120])
    check('android: status bar style set for the theme', (await p.evaluate('window.__native.bars'))[:1] == ['LIGHT'])
    check('android: no errors', not a.errors, a.errors)
    await a.close()

async def t_stuck(pw, br):
    """If app.js can't start, people get a retry instead of an endless Loading screen."""
    a = App(pw, br, me='dana', db=family())
    a.ctx = await br.new_context(viewport={'width': 390, 'height': 844})
    async def broken(r):
        if r.request.url.endswith('/app.js'): return await r.fulfill(body='throw new Error("boom")', content_type='text/javascript')
        return await route(r)
    await a.ctx.route('**/*', broken)
    a.page = await a.ctx.new_page()
    await a.page.goto(APP + 'index.html#home')
    await a.page.wait_for_selector('#screen button.btn', timeout=8000)
    check('startup failure shows Try again instead of endless Loading', 'Try again' in await a.text())
    await a.ctx.close()

async def t_dates(pw, br):
    """Logged-at stamps show the phone's local day, not the UTC day; one hour reads "1 hr"."""
    db = family()
    db['entries'].append(dict(id='e9', circle_id='c1', user_id='dana', what='Late visit', hours=1, miles=None, entry_date='2026-12-16', created_at='2026-12-17T01:38:00Z'))
    a = App(pw, br, me='dana', db=db)
    a.ctx = await br.new_context(viewport={'width': 390, 'height': 844}, timezone_id='America/New_York')
    await a.ctx.route('**/*', route); a.page = await a.ctx.new_page()
    await a.page.add_init_script(f'window.__FAKE = {__import__("json").dumps({"me": "dana", "db": db})};')
    await a.page.goto(APP + 'index.html#record'); await a.page.wait_for_function("document.querySelector('#screen h1')?.innerText === 'Record'")
    txt = await a.text()
    check('logged date uses local time (Dec 16 evening in New York)', '1 hr · added Dec 16' in txt, [l for l in txt.split('\n') if 'added' in l][:3])
    await a.ctx.close()

async def t_drafts(pw, br):
    """Unsaved form text and the open tab survive Android's light/dark refresh, which starts a NEW web view:
    sessionStorage is empty and the page opens at the start URL with no #tab."""
    a = await App(pw, br, me='dana', db=family()).open()
    p = a.page
    home = "document.querySelector('#screen h1') && !document.querySelector('#screen').innerText.includes('Loading')"
    async def fresh_webview():
        await p.evaluate("sessionStorage.clear(); location.replace(location.pathname)")
        await p.wait_for_timeout(300); await p.wait_for_function(home); await p.wait_for_timeout(400)
    for act, tab, fid, typed in [('log', 'home', 'lw', 'TEST draft visit'), ('cost', 'money', 'ca', '12.34'), ('update', 'home', 'ub', 'TEST draft update')]:
        await p.evaluate(f"location.hash = '#{tab}'"); await p.wait_for_timeout(200)
        await p.click(f'#screen [data-a="{act}"]'); await p.fill(f'#{fid}', typed); await p.wait_for_timeout(100)
        await fresh_webview()
        val = await p.evaluate(f"document.querySelector('#scrim.on #{fid}')?.value")
        check(f'draft survives a fresh web view: {act} form reopens with the typed text', val == typed, val)
        check(f'draft survives a fresh web view: {act} reopens on the {tab} tab', await p.evaluate("location.hash") == '#' + tab, await p.evaluate("location.hash"))
        await p.click('#sheet [data-a="close"]'); await p.wait_for_timeout(100)
        await fresh_webview()
        check(f'draft survives a fresh web view: {act} stays closed after Cancel', not await p.evaluate("document.querySelector('#scrim').classList.contains('on')"))
    # tap outside closes and forgets the draft
    await p.evaluate("location.hash = '#home'"); await p.wait_for_timeout(200)
    await p.click('#screen [data-a="log"]'); await p.fill('#lw', 'TEST dismissed'); await p.mouse.click(5, 5); await p.wait_for_timeout(100)
    await fresh_webview()
    check('draft: tapping outside the form forgets it', not await p.evaluate("document.querySelector('#scrim').classList.contains('on')"))
    # the open tab alone (no form) also comes back
    await p.evaluate("location.hash = '#record'"); await p.wait_for_timeout(200)
    await fresh_webview()
    check('fresh web view returns to the tab that was open (Record)', await p.evaluate("location.hash") == '#record', await p.evaluate("location.hash"))
    # an old draft (over 30 minutes) is not brought back
    await p.evaluate("location.hash = '#home'"); await p.wait_for_timeout(200)
    await p.click('#screen [data-a="log"]'); await p.fill('#lw', 'TEST old'); await p.wait_for_timeout(100)
    await p.evaluate("const d = JSON.parse(localStorage.getItem('ct-draft')); d.at -= 31 * 60e3; localStorage.setItem('ct-draft', JSON.stringify(d))")
    await fresh_webview()
    check('draft older than 30 minutes is not brought back', not await p.evaluate("document.querySelector('#scrim').classList.contains('on')"))
    await a.close()

async def t_layout(pw, br):
    """Nothing wider than the phone, and nav stays inside the screen, on every tab at 360px."""
    a = await App(pw, br, me='dana', db=family()).open()
    p = a.page
    await p.set_viewport_size({'width': 360, 'height': 740})
    for tab in ['home', 'asks', 'money', 'record']:
        await p.evaluate(f"location.hash = '#{tab}'"); await p.wait_for_timeout(150)
        over = await p.evaluate("[...document.querySelectorAll('#screen *')].filter(e => e.getBoundingClientRect().right > innerWidth + 1).map(e => e.className || e.tagName).slice(0,5)")
        check(f'layout 360px: nothing spills sideways on {tab}', not over, over)
    # Record summary cards: three across normally; one column, nothing cut off, at a Samsung max-zoom size
    await p.evaluate("location.hash = '#record'"); await p.wait_for_timeout(150)
    fit = "[...document.querySelectorAll('.stats b')].every(b => b.scrollWidth <= b.clientWidth + 1)"
    cols = "getComputedStyle(document.querySelector('.stats')).gridTemplateColumns.split(' ').length"
    check('summary cards: three across at normal size, numbers fit', await p.evaluate(cols) == 3 and await p.evaluate(fit), await p.evaluate(cols))
    await p.set_viewport_size({'width': 320, 'height': 690})
    await p.add_style_tag(content='.stats b{font-size:40px!important}.stats .m{font-size:28px!important}')
    await p.evaluate("dispatchEvent(new Event('resize'))"); await p.wait_for_timeout(100)
    check('summary cards: one column and numbers fit at max font + max screen zoom', await p.evaluate(cols) == 1 and await p.evaluate(fit), await p.evaluate(cols))
    await p.evaluate("location.hash = '#home'"); await p.wait_for_timeout(100); await p.evaluate("location.hash = '#record'"); await p.wait_for_timeout(150)
    check('summary cards: stay stacked after leaving and returning to Record', await p.evaluate(cols) == 1, await p.evaluate(cols))
    await a.close()

async def t_cost_split(pw, br):
    """A babysitter (Jen) taken out of the cost split owes nothing but is paid back for what she buys."""
    a = await App(pw, br, me='dana', db=family()).open()
    p = a.page
    await p.click('[data-a=settings]')
    check('split: organizer can open each person', await p.locator('#sheet [data-a=person]').count() == 3)
    await p.click('#sheet [data-a=person][data-id=jen]'); box = p.locator('#sheet input[data-a=split][data-id=jen]')
    await box.click()
    check('split: unticking says Jen is out', 'no longer shares costs' in await a.toast())
    st = await a.db_state()
    check('split: saved on Jen', next(m for m in st['members'] if m['user_id'] == 'jen')['shares_costs'] is False)
    await p.keyboard.press('Escape'); await p.click('nav a[href="#money"]')
    await p.wait_for_function("document.querySelector('#screen').innerText.includes(`doesn't share costs`)", timeout=3000)
    t = await a.text()
    check('split: Money splits between 2 people and names who is out', 'by 2 people' in t and "doesn't share costs: Jen" in t, t[:300])
    check('split: no errors', not a.errors, a.errors)
    await a.close()
    # Jen (out of the split) buys dog food: she is owed the full amount, and owes nothing
    st['costs'].append(dict(id='k9', circle_id='c1', name='Dog food', amount_cents=6000, paid_by='jen', spent_on=st['costs'][0]['spent_on'], created_at=st['costs'][0]['created_at']))
    st['payments'] = []
    j = await App(pw, br, me='jen', db=st).open()
    jt = await j.text()
    check('split: helper out of the split owes nothing', 'Your share to' not in jt, jt[:400])
    await j.page.click('nav a[href="#money"]')
    jt = await j.text()
    check('split: helper is paid back for what she bought', 'share to you' in jt or 'Coming to you' in jt, jt[:500])
    await j.page.click('[data-a=cost]')
    check('split: cost sheet tells the helper she is paid back in full', 'pay you back in full' in await j.text('#sheet'))
    await j.page.keyboard.press('Escape')
    await j.page.evaluate("location.hash='#home'"); await j.page.click('[data-a=settings]'); await j.page.click('#sheet [data-a=person][data-id=jen]')
    check('split: only the caregiver can change the split', await j.page.locator('#sheet input[data-a=split]').count() == 0)
    await j.close()

async def t_doses(pw, br):
    # Off for launch: a circle that has never tracked a medication isn't offered it
    z = await App(pw, br, me='dana', db=family()).open()
    check('doses: off for launch, no Track a medication link', await z.page.locator('[data-a=meds]').count() == 0)
    await z.close()
    # A circle that already tracks one (here, a stopped one) keeps the feature
    db = family()
    db['meds'] = [dict(id='m0', circle_id='c1', name='Old prescription', dose=None, times=['09:00'], active=False, created_by='dana', created_at=db['costs'][0]['created_at'], stopped_at=db['costs'][0]['created_at'])]
    a = await App(pw, br, me='dana', db=db).open()
    p = a.page
    check('doses: no meds card until one is added', 'Medications today' not in await a.text())
    await p.click('[data-a=meds]')
    await p.fill('#mn', 'Carprofen'); await p.fill('#md', '75 mg, with food'); await p.fill('#mt', 'noon, 8 pm')
    await p.click('#f-med button:not([type=button])')
    check('doses: medication added', 'Medication added' in await a.toast())
    st = await a.db_state()
    cm = next(x for x in st['meds'] if x['name'] == 'Carprofen'); check('doses: times read as 12:00 and 20:00', cm['times'] == ['12:00', '20:00'], cm['times'])
    await p.fill('#mn', 'Bad'); await p.fill('#mt', 'whenever'); await p.click('#f-med button:not([type=button])')
    check('doses: unreadable time explained', "couldn't read" in await a.toast())
    await p.keyboard.press('Escape')
    t = await a.text()
    check('doses: Home lists today\'s two doses', 'Medications today' in t and t.count('Carprofen') == 2, t[:500])
    await p.click('[data-a=gave][data-t="12:00"]')
    check('doses: Gave it', 'Dose marked given' in await a.toast())
    check('doses: shows who gave it', 'Given by You at' in await a.text())
    check('doses: giver can undo right away', await p.locator('[data-a=undodose]').count() == 1)
    st = await a.db_state()
    await a.close()
    # Marcus's phone was open before Dana tapped: he tries to give the same dose
    m = await App(pw, br, me='marcus', db=st).open()
    mp = m.page
    check('doses: everyone sees Dana gave it', 'Given by Dana at' in await m.text())
    check('doses: no undo for someone else\'s dose', await mp.locator('[data-a=undodose]').count() == 0)
    await mp.evaluate("document.querySelector('[data-a=gave]').dataset.t = '12:00'")
    await mp.click('[data-a=gave]')
    check('doses: a second "Gave it" for the same dose is refused', 'already gave that dose' in await m.toast())
    st2 = await m.db_state()
    check('doses: still only one dose given', len(st2['doses']) == 1, st2['doses'])
    await mp.click('nav a[href="#record"]'); await mp.click('[data-rec=dana]')
    check('doses: dose appears in the giver\'s record', 'Gave Carprofen' in await m.text())
    await m.close()
    # Undo, then stop the medication
    a = await App(pw, br, me='dana', db=st2).open()
    p = a.page
    await p.click('[data-a=undodose]')
    check('doses: undo removes the mark', 'Dose unmarked' in await a.toast() and 'Given by' not in await a.text())
    await p.click('[data-a=meds]'); await p.click('[data-a=askstopmed]'); await p.click('[data-a=stopmed]')
    check('doses: medication stopped', 'Medication stopped' in await a.toast())
    check('doses: card gone after stopping', 'Medications today' not in await a.text())
    check('doses: no errors', not a.errors, a.errors)
    await a.close()

async def t_push(pw, br):
    # Web: Home offers notifications; Turn on registers sw.js, subscribes with the public key and saves the address
    a = App(pw, br, me='dana', db=family())
    a.extra_js = WEBPUSH_JS
    await a.open(); p = a.page
    check('push web: Home offers notifications', 'Hear when something changes' in await a.text())
    await p.click('[data-a=pushon]')
    check('push web: turned on', 'Notifications are on' in await a.toast())
    st = await a.db_state()
    check('push web: address saved for Dana', len(st['push_subs']) == 1 and st['push_subs'][0]['user_id'] == 'dana' and st['push_subs'][0]['kind'] == 'web' and 'push.example' in st['push_subs'][0]['token'], st['push_subs'])
    check('push web: service worker sw.js, 65-byte public key', await p.evaluate('__push.sw') == 'sw.js' and await p.evaluate('__push.key') == 65)
    check('push web: prompt gone after turning on', 'Hear when something changes' not in await a.text())
    await p.click('[data-a=settings]')
    check('push web: Settings shows On', 'Turn off' in await a.text('#sheet'))
    await p.click('[data-a=pushoff]')
    check('push web: turned off', 'Notifications are off' in await a.toast())
    st = await a.db_state()
    check('push web: address removed', st['push_subs'] == [] and await p.evaluate('__push.unsubscribed') == 1, st['push_subs'])
    check('push web: no errors', not a.errors, a.errors)
    await a.close()
    # Web: Not now hides the prompt; denying permission explains
    b = App(pw, br, me='marcus', db=family()); b.extra_js = WEBPUSH_JS
    await b.open(); bp = b.page
    await bp.click('[data-a=pushlater]')
    check('push web: Not now hides the prompt', 'Hear when something changes' not in await b.text())
    await bp.evaluate("__push.answer = 'denied'"); await bp.click('[data-a=settings]'); await bp.click('#sheet [data-a=pushon]')
    check('push web: denied permission explained', 'off for this browser' in await b.toast())
    check('push web: nothing saved when denied', (await b.db_state())['push_subs'] == [])
    await b.close()
    # Browser without push support: no prompt, Settings explains
    c = App(pw, br, me='jen', db=family()); c.extra_js = 'delete window.PushManager;'
    await c.open()
    check('push: no prompt where unsupported', 'Hear when something changes' not in await c.text())
    await c.page.click('[data-a=settings]')
    check('push: Settings explains unsupported browser', "can't show notifications" in await c.text('#sheet'))
    await c.close()
    # Android build without Firebase config: no prompt, no plugin calls
    e = App(pw, br, me='dana', db=family(), native=True); e.extra_js = 'window.__noPushPlugin = true;'
    await e.open()
    check('push android: no prompt when the build has no notifications', 'Hear when something changes' not in await e.text())
    check('push android (no plugin): no errors', not e.errors, e.errors)
    await e.close()
    # iPhone: the same plugin hands back an Apple device token, saved as kind apns
    i = App(pw, br, me='dana', db=family(), native=True); i.extra_js = "window.__platform = 'ios';"
    await i.open(); ip = i.page
    await ip.click('[data-a=pushon]')
    await ip.wait_for_function("window.__FAKE.db.push_subs.length === 1")
    st = await i.db_state()
    check('push iphone: Apple token saved as apns', st['push_subs'][0]['kind'] == 'apns', st['push_subs'])
    check('push iphone: no errors', not i.errors, i.errors)
    await i.close()
    # Android: permission, register, token saved; a tapped notification opens its tab; sign-out removes the address
    d = await App(pw, br, me='dana', db=family(), native=True).open(); dp = d.page
    await dp.click('[data-a=pushon]')
    check('push android: turned on', 'Notifications are on' in await d.toast())
    await dp.wait_for_function("window.__FAKE.db.push_subs.length === 1")
    st = await d.db_state()
    check('push android: FCM token saved', st['push_subs'][0]['kind'] == 'fcm' and st['push_subs'][0]['token'] == 'fcm-token-1', st['push_subs'])
    await dp.evaluate("__native.ls['PushNotifications.pushNotificationActionPerformed'].forEach(f => f({notification: {data: {tab: 'money'}}}))")
    await dp.wait_for_function("location.hash === '#money'")
    check('push android: tapping a notification opens its tab', True)
    await dp.evaluate("__native.ls['PushNotifications.pushNotificationReceived'].forEach(f => f({title: 'Dana needs help'}))")
    check('push android: notification while open shows a toast', 'Dana needs help' in await d.toast())
    await dp.click('nav a[href="#home"]'); await dp.click('[data-a=settings]'); await dp.click('#sheet [data-a=signout]')
    await dp.wait_for_selector('#em')
    st = await d.db_state()
    check('push android: sign-out removes this phone\'s address', st['push_subs'] == [] and await dp.evaluate('__native.unregistered'), st['push_subs'])
    check('push android: no errors', not d.errors, d.errors)
    await d.close()

async def t_former(pw, br):
    # Dana removes Jen. Jen's share of past costs stays in the split (it used to drop out).
    a = await App(pw, br, me='dana', db=family()).open('#home')
    p = a.page
    await p.click('[data-a=settings]'); await p.click('#sheet [data-a=person][data-id=jen]'); await p.click('#sheet [data-a=askremove][data-id=jen]')
    check('former: remove warning says the share stays', "share of costs so far doesn't change" in await a.text('#sheet'))
    await p.click('#sheet [data-a=remove]')
    check('former: removed', 'Removed' in await a.toast())
    async def shows(txt):
        try: await p.wait_for_function("t => document.querySelector('#screen').innerText.includes(t)", arg=txt, timeout=4000); return True
        except Exception: return False
    await p.click('nav a[href="#money"]')
    check('former: Marcus still owes his share', await shows("Marcus' share to you: $263.30"), (await a.text())[:600])
    check('former: Jen (left) still owes hers', await shows('Share from Jen (left the circle): $190.60'), (await a.text())[:600])
    check('former: no reminders to someone who left', await p.locator('[data-a=nudge][data-to=jen]').count() == 0)
    check('former: split card explains', await shows('people who left keep their share'))
    await p.click('nav a[href="#record"]')
    check('former: Jen keeps a record tab', await shows('Jen (left)'), (await a.text())[:300])
    check('former: no errors', not a.errors, a.errors)
    await a.close()
    # Jen bought something before leaving; Marcus pays her; the caregiver confirms for her
    db = family()
    jen = next(m for m in db['members'] if m['user_id'] == 'jen'); jen.update(status='removed', left_at='2099-01-01T00:00:00Z', pay_handles={'Venmo': '@jen-r'})
    db['costs'].append(dict(id='k9', circle_id='c1', name='Vet visit', amount_cents=60000, paid_by='jen', spent_on=db['costs'][0]['spent_on'], created_at=db['costs'][0]['created_at']))
    m = await App(pw, br, me='marcus', db=db).open('#money')
    mt = await m.text()
    check('former: Marcus is told he owes Jen', 'Your share to Jen (left the circle)' in mt and '$209.40' in mt, mt[:600])
    await m.page.click('[data-a=pay][data-to=jen]')
    check('former: Jen\'s Venmo still offered', '@jen-r' in await m.text('#sheet'))
    await m.page.click('#sheet button[data-a=sent]')
    await m.page.wait_for_function("document.querySelector('#screen').innerText.includes('organizer confirms')", timeout=3000)
    check('former: payer told the caregiver confirms', True)
    st = await m.db_state(); await m.close()
    d = await App(pw, br, me='dana', db=st).open('#money')
    await d.page.click('[data-a=confirmfor]')
    check('former: caregiver confirmed for Jen', 'Confirmed' in await d.toast())
    st = await d.db_state()
    check('former: payment marked confirmed', any(x['to_user'] == 'jen' and x['status'] == 'confirmed' for x in st['payments']), st['payments'])
    check('former: Marcus no longer owes Jen', 'to Jen (left' not in await d.text())
    check('former: no errors (2)', not d.errors, d.errors)
    await d.close()

async def t_delete_account(pw, br):
    a = await App(pw, br, me='marcus', db=family()).open('#home')
    p = a.page
    await p.click('[data-a=settings]'); await p.click('#sheet [data-a=askdelete]')
    sh = await a.text('#sheet')
    check('delete: explains what stays and that it is permanent', "can't be undone" in sh and 'Former member' in sh, sh)
    check('delete: no email hand-off any more', await p.locator('#sheet a[href^="mailto:"]').count() == 0)
    await p.fill('#dc', 'nope'); await p.click('#f-delete button:not([type=button])')
    check('delete: needs DELETE typed', 'Type DELETE' in await a.toast())
    await p.fill('#dc', 'delete'); await p.click('#f-delete button:not([type=button])')
    await p.wait_for_selector('#em')
    check('delete: back at sign-in with a confirmation', 'Your account was deleted' in await a.text())
    st = await a.db_state()
    mm = next(x for x in st['members'] if x['user_id'] == 'marcus')
    check('delete: becomes Former member with handles erased', mm['display_name'] == 'Former member' and mm['status'] == 'removed' and mm['left_at'] and mm['pay_handles'] == {}, mm)
    check('delete: claimed asks reopened', all(x['taken_by'] != 'marcus' for x in st['asks']))
    check('delete: no errors', not [e for e in a.errors if 'Type DELETE' not in e], a.errors)
    await a.close()
    d = await App(pw, br, me='dana', db=st).open('#money')
    check('delete: Dana still sees what the former member owes', 'Share from Former member: $263.30' in await d.text(), (await d.text())[:500])
    await d.close()
    # The only caregiver: someone takes over
    c = await App(pw, br, me='dana', db=family()).open('#home')
    await c.page.click('[data-a=settings]'); await c.page.click('#sheet [data-a=askdelete]')
    check('delete: caregiver told who takes over', 'Marcus becomes organizer' in await c.text('#sheet'))
    await c.close()
    # Alone in a circle: the circle goes too
    solo = family(); solo['members'] = [x for x in solo['members'] if x['user_id'] == 'dana']
    s1 = await App(pw, br, me='dana', db=solo).open('#home')
    await s1.page.click('[data-a=settings]'); await s1.page.click('#sheet [data-a=askdelete]')
    check('delete: solo circle will be deleted', 'circle and its record are deleted' in await s1.text('#sheet'))
    await s1.page.fill('#dc', 'DELETE'); await s1.page.click('#f-delete button:not([type=button])')
    await s1.page.wait_for_selector('#em')
    st = await s1.db_state()
    check('delete: solo circle and its record removed', st['circles'] == [] and st['costs'] == [], (st['circles'], len(st['costs'])))
    await s1.close()

async def t_keyboard(pw, br):
    # iPhone keyboard: the visual viewport shrinks, the page doesn't, and iOS scrolls the whole page up
    a = await App(pw, br, me='dana', db=family()).open('#home'); p = a.page
    await p.set_viewport_size({'width': 390, 'height': 844})
    await p.click('[data-a=log]')
    await p.locator('#sheet input:visible, #sheet textarea:visible').first.focus()
    await p.evaluate("""() => { document.body.style.minHeight = '1400px'; window.scrollTo(0, 120);
      Object.defineProperty(visualViewport, 'height', { value: 500, configurable: true });
      visualViewport.dispatchEvent(new Event('resize')); }""")
    await p.wait_for_timeout(150)
    r = await p.evaluate("""() => { const b = q => document.querySelector(q).getBoundingClientRect();
      return { y: scrollY, top: b('.phone').top, h: b('.phone').height, sheet: b('#sheet').bottom, f: document.activeElement.getBoundingClientRect().bottom }; }""")
    check('keyboard: page stays put, header not under the clock', r['y'] == 0 and r['top'] == 0, r)
    check('keyboard: app, sheet and field fit above it', r['h'] == 500 and r['sheet'] <= 500 and r['f'] <= 500, r)
    await p.evaluate("() => { delete visualViewport.height; visualViewport.dispatchEvent(new Event('resize')); }")
    h = await p.evaluate("document.querySelector('.phone').getBoundingClientRect().height")
    check('keyboard: full height back when it closes', h == 844, h)
    # Hardware keyboard: only the thin bar shows, the height stays the same, and iOS still slides the page
    await p.evaluate("() => window.scrollTo(0, 60)"); await p.wait_for_timeout(150)
    r = await p.evaluate("({ y: scrollY, top: document.querySelector('.phone').getBoundingClientRect().top })")
    check('keyboard: thin bar only, page stays put', r['y'] == 0 and r['top'] == 0, r)
    check('keyboard: no errors', not a.errors, a.errors)
    await a.close()

async def t_self_contained(pw, br):
    # The real library (not the fake) with every outside address blocked: the app must still open, asking for nothing
    ctx = await br.new_context(viewport={'width': 390, 'height': 844}); p = await ctx.new_page(); outside, errs = [], []
    async def only_app(r):
        u = r.request.url
        if not u.startswith(APP): outside.append(u); return await r.abort()
        f = DOCS / (u[len(APP):].split('?')[0].split('#')[0] or 'index.html')
        if not f.is_file(): return await r.fulfill(status=404, body='')
        await r.fulfill(path=str(f), content_type={'.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.woff2': 'font/woff2', '.svg': 'image/svg+xml'}.get(f.suffix, 'application/octet-stream'))
    await ctx.route('**/*', only_app); p.on('pageerror', lambda e: errs.append(str(e)))
    await p.goto(APP + 'index.html'); await p.wait_for_selector('#em', timeout=8000)
    fonts = await p.evaluate("document.fonts.ready.then(() => [...document.fonts].filter(f => f.status === 'loaded').map(f => f.family).sort())")
    check('self-contained: opens to sign-in with no outside downloads', not outside and not errs, (outside, errs))
    check('self-contained: its own fonts load', {'Inter', 'Manrope'} <= set(x.strip('"') for x in fonts), fonts)
    for page in ['privacy.html', 'support.html', 'delete-account.html']: await p.goto(APP + page)
    check('self-contained: legal and support pages too', not outside, outside)
    await ctx.close()

async def main():
    async with async_playwright() as pw:
        br = await pw.chromium.launch(executable_path=CHROME)
        tests = [lambda: t_reviewer(pw, br), lambda: t_drafts(pw, br), lambda: t_sign_in(pw, br, False), lambda: t_sign_in(pw, br, True), lambda: t_join_by_paste(pw, br),
                 lambda: t_caregiver(pw, br), lambda: t_week(pw, br), lambda: t_refills(pw, br), lambda: t_push_fails(pw, br), lambda: t_circles(pw, br), lambda: t_new_circle(pw, br), lambda: t_two_weeks(pw, br), lambda: t_organizers(pw, br), lambda: t_tour(pw, br), lambda: t_refresh(pw, br), lambda: t_sibling_pays(pw, br, False), lambda: t_sibling_pays(pw, br, True),
                 lambda: t_claim(pw, br), lambda: t_words(pw, br), lambda: t_android_extras(pw, br), lambda: t_stuck(pw, br), lambda: t_dates(pw, br), lambda: t_layout(pw, br), lambda: t_self_contained(pw, br), lambda: t_keyboard(pw, br), lambda: t_cost_split(pw, br), lambda: t_doses(pw, br), lambda: t_push(pw, br), lambda: t_former(pw, br), lambda: t_delete_account(pw, br)]
        for t in tests:
            try: await t()
            except Exception as e: RESULTS.append((f'CRASH in test', False, traceback.format_exc(limit=3)))
        await br.close()
    bad = [r for r in RESULTS if not r[1]]
    for n, ok, d in RESULTS: print(('PASS ' if ok else 'FAIL ') + n + ('' if ok else f'   -> {d}'))
    print(f'\n{len(RESULTS) - len(bad)}/{len(RESULTS)} checks passed')
    sys.exit(1 if bad else 0)

asyncio.run(main())
