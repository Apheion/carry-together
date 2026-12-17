"""Sample family for tests and store screenshots: Dana cares for Mom; Marcus and Jen share the load."""
from datetime import date, datetime, timedelta, timezone

def family():
    t = date.today()
    d = lambda n: (t - timedelta(days=n)).isoformat()
    ts = lambda h: (datetime.now(timezone.utc) - timedelta(hours=h)).isoformat()
    C = 'c1'
    mem = lambda u, n, r, h=None, s='active', j=0: dict(circle_id=C, user_id=u, display_name=n, role=r, status=s, joined_at=ts(900 - j), pay_handles=h or {})
    return {
        'circles': [dict(id=C, care_for='Mom')],
        'members': [mem('dana', 'Dana', 'caregiver', {'Venmo': '@dana-r', 'Cash App': '$danar'}), mem('marcus', 'Marcus', 'sibling', {'Venmo': '@marcus-r'}, j=1), mem('jen', 'Jen', 'sibling', j=2)],
        'asks': [
            dict(id='a1', circle_id=C, title='Drive Mom to cardiology', when_text='Thu 2:30 pm', weekly=False, created_by='dana', taken_by=None, done_at=None, kept=0, due=0, created_at=ts(5)),
            dict(id='a2', circle_id=C, title='Pick up prescriptions', when_text='Any day this week', weekly=False, created_by='dana', taken_by=None, done_at=None, kept=0, due=0, created_at=ts(20)),
            dict(id='a3', circle_id=C, title='Sunday dinner with Mom', when_text='Sundays 5:00 pm', weekly=True, created_by='dana', taken_by='marcus', done_at=None, kept=5, due=6, created_at=ts(800)),
            dict(id='a4', circle_id=C, title='Weekly phone call and pill check', when_text='Wednesdays', weekly=True, created_by='dana', taken_by='jen', done_at=None, kept=4, due=4, created_at=ts(700)),
            dict(id='a5', circle_id=C, title='Fix the porch railing', when_text='Saturday', weekly=False, created_by='dana', taken_by='marcus', done_at=None, kept=0, due=0, created_at=ts(30)),
        ],
        'costs': [
            dict(id='k1', circle_id=C, name='Adult day program (December)', amount_cents=96000, paid_by='dana', spent_on=d(3), created_at=ts(70)),
            dict(id='k2', circle_id=C, name='Pharmacy copays', amount_cents=8450, paid_by='dana', spent_on=d(6), created_at=ts(140)),
            dict(id='k3', circle_id=C, name='Groceries for Mom', amount_cents=12730, paid_by='marcus', spent_on=d(8), created_at=ts(190)),
        ],
        'entries': [
            dict(id='e1', circle_id=C, user_id='dana', what='Cardiology follow-up and pharmacy', hours=3.5, miles=24, entry_date=d(1), created_at=ts(20)),
            dict(id='e2', circle_id=C, user_id='dana', what='Meal prep and laundry', hours=4, miles=None, entry_date=d(3), created_at=ts(66)),
            dict(id='e3', circle_id=C, user_id='dana', what='Overnight stay after fall', hours=10, miles=12, entry_date=d(7), created_at=ts(160)),
            dict(id='e4', circle_id=C, user_id='marcus', what='Sunday dinner', hours=3, miles=40, entry_date=d(4), created_at=ts(90)),
            dict(id='e5', circle_id=C, user_id='jen', what='Phone call and pill check', hours=0.5, miles=None, entry_date=d(2), created_at=ts(44)),
        ],
        'updates': [dict(id='u1', circle_id=C, author='dana', body="Mom's cardiology visit went well. Blood pressure is down and the doctor wants a recheck in 6 weeks. She asked about Sunday dinner.", created_at=ts(3))],
        'update_reads': [dict(update_id='u1', user_id='marcus')],
        'payments': [dict(id='p1', circle_id=C, from_user='jen', to_user='dana', amount_cents=20000, via='Venmo', status='confirmed', created_at=ts(100), confirmed_at=ts(98))],
        'nudges': [], 'invites': [],
    }
