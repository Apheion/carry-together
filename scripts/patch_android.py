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

# Re-apply the navigation-bar icon color when dark mode is switched while the app is open
# (Capacitor's activity handles uiMode changes itself, so the theme above only applies at launch).
java_root = res.parent / 'java'
acts = list(java_root.rglob('MainActivity.java')) if java_root.exists() else []
for act in acts:
    pkg = re.search(r'^package ([\w.]+);', act.read_text(), re.M).group(1)
    act.write_text(f'''package {pkg};

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.res.Configuration;
import android.os.Build;
import android.os.Bundle;
import android.util.Log;
import androidx.core.view.WindowCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {{
    // Alerts drop down as a banner, like a text message. Without a high-importance channel Android only
    // shows a small icon in the status bar. The manifest names this channel as the default for pushes.
    @Override
    protected void onCreate(Bundle savedInstanceState) {{
        super.onCreate(savedInstanceState);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {{
            NotificationChannel ch = new NotificationChannel("ct_alerts", "Circle alerts", NotificationManager.IMPORTANCE_HIGH);
            ch.setDescription("When someone in your circle needs help, posts an update or can't make it");
            ch.enableVibration(true);
            getSystemService(NotificationManager.class).createNotificationChannel(ch);
        }}
    }}

    private void syncNavBar() {{
        boolean night = (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
        WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView()).setAppearanceLightNavigationBars(!night);
        Log.i("CTBars", "night=" + night + " lightNavIcons=" + !night);
    }}

    private void syncSoon() {{
        syncNavBar();
        getWindow().getDecorView().postDelayed(this::syncNavBar, 250);
        getWindow().getDecorView().postDelayed(this::syncNavBar, 1000);
    }}

    @Override
    public void onResume() {{
        super.onResume();
        syncSoon();
    }}

    @Override
    public void onConfigurationChanged(Configuration newConfig) {{
        super.onConfigurationChanged(newConfig);
        syncSoon();
    }}
}}
''')
    print('patched', act)
if not acts:
    sys.exit('MainActivity.java not found')

# Let Android recreate the screen when light/dark mode changes (like a fresh start, which tests show is
# always right) instead of Capacitor handling the change in place, which left the navigation icons dim.
manifest = res.parent / 'AndroidManifest.xml'
m = manifest.read_text()
m2 = re.sub(r'(android:configChanges="[^"]*?)\|?uiMode', r'\1', m)
if m2 == m and 'uiMode' in m:
    sys.exit('could not remove uiMode from configChanges')
manifest.write_text(m2)
print('manifest configChanges:', re.search(r'android:configChanges="([^"]*)"', m2).group(1) if 'configChanges' in m2 else 'none')

# Notification icon: Android shows the small icon as a white silhouette, so it gets its own one-color
# drawing of the two linked rings (the app icon would show as a white square).
drawable = res / 'drawable'
drawable.mkdir(exist_ok=True)
(drawable / 'ic_stat_ct.xml').write_text("""<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android" android:width="24dp" android:height="24dp" android:viewportWidth="24" android:viewportHeight="24">
    <group android:rotation="45" android:pivotX="12" android:pivotY="12">
        <path android:strokeColor="#FFFFFFFF" android:strokeWidth="2" android:fillColor="#00000000" android:pathData="M9,7 a3,3 0 0 1 6,0 v10 a3,3 0 0 1 -6,0 z"/>
        <path android:strokeColor="#FFFFFFFF" android:strokeWidth="2" android:fillColor="#00000000" android:pathData="M7,9 h10 a3,3 0 0 1 0,6 h-10 a3,3 0 0 1 0,-6 z"/>
    </group>
</vector>
""")
m = manifest.read_text()
meta = ('<meta-data android:name="com.google.firebase.messaging.default_notification_icon" android:resource="@drawable/ic_stat_ct" />\n'
        '        <meta-data android:name="com.google.firebase.messaging.default_notification_color" android:resource="@color/ct_notify" />\n'
        '        <meta-data android:name="com.google.firebase.messaging.default_notification_channel_id" android:value="ct_alerts" />\n    ')
if 'default_notification_icon' not in m:
    m = m.replace('</application>', '    ' + meta + '</application>', 1)
    manifest.write_text(m)
(res / 'values' / 'ct_colors.xml').write_text('<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ct_notify">#1E6B64</color>\n</resources>\n')
print('notification icon added')
