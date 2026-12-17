"""Run after `npx cap add android` (see .github/workflows/android.yml).
Makes the Android 3-button navigation bar use light icons in dark mode and dark icons in light mode,
at the theme level, so it's right even before the web app starts (SystemBars.setStyle alone didn't
change the navigation bar on a Samsung with Android 17)."""
import pathlib, re, sys

res = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else 'android/app/src/main/res')
styles = res / 'values' / 'styles.xml'
s = styles.read_text()
if 'xmlns:tools' not in s:
    s = s.replace('<resources>', '<resources xmlns:tools="http://schemas.android.com/tools">', 1)
item = '<item name="android:windowLightNavigationBar" tools:targetApi="27">@bool/ct_light_bars</item>'
for theme in ('AppTheme.NoActionBar', 'AppTheme.NoActionBarLaunch'):
    m = re.search(r'(<style name="%s"[^>]*>)' % re.escape(theme), s)
    if m and item not in s[m.end():s.find('</style>', m.end())]:
        s = s[:m.end()] + '\n        ' + item + s[m.end():]
styles.write_text(s)
for folder, val in (('values', 'true'), ('values-night', 'false')):
    (res / folder).mkdir(exist_ok=True)
    (res / folder / 'ct_bars.xml').write_text(f'<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <bool name="ct_light_bars">{val}</bool>\n</resources>\n')
print('patched', styles, s.count('ct_light_bars'), 'theme(s)')
