"""Patches the freshly generated ios/ project for push notifications (run by .github/workflows/ios.yml).
1. App.entitlements with aps-environment=production (TestFlight and App Store builds use Apple's production push service).
2. AppDelegate hooks that pass Apple's device token, or the error, to the Capacitor push plugin."""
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
print('patched: App.entitlements (aps-environment=production), AppDelegate push hooks')
