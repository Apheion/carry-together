"""Patches the freshly generated ios/ project for push notifications (run by .github/workflows/ios.yml).
1. App.entitlements with aps-environment=production (TestFlight and App Store builds use Apple's production push service).
2. iPhone only: the app is laid out for a phone. (iPads can still run it in iPhone mode. iPad support can be added
   later, but Apple doesn't allow taking it away once released.)
3. AppDelegate hooks that pass Apple's device token, or the error, to the Capacitor push plugin."""
import pathlib, re, sys

app = pathlib.Path('ios/App/App')
(app / 'App.entitlements').write_text('''<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>aps-environment</key>
  <string>production</string>
</dict>
</plist>
''')

proj = pathlib.Path('ios/App/App.xcodeproj/project.pbxproj')
pbx, n = re.subn(r'TARGETED_DEVICE_FAMILY = "?1,2"?;', 'TARGETED_DEVICE_FAMILY = 1;', proj.read_text())
if not n: sys.exit('project.pbxproj: TARGETED_DEVICE_FAMILY not found')
proj.write_text(pbx)

d = app / 'AppDelegate.swift'
src = d.read_text()
if 'capacitorDidRegisterForRemoteNotifications' not in src:
    hooks = '''
    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        NotificationCenter.default.post(name: .capacitorDidRegisterForRemoteNotifications, object: deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        NotificationCenter.default.post(name: .capacitorDidFailToRegisterForRemoteNotifications, object: error)
    }
'''
    i = src.rstrip().rfind('}')   # end of the AppDelegate class (the last brace in the file)
    if i < 0: sys.exit('AppDelegate.swift: class end not found')
    src = src[:i].rstrip() + '\n' + hooks + '}\n'
    d.write_text(src)
print('patched: App.entitlements (aps-environment=production), iPhone only, AppDelegate push hooks')
