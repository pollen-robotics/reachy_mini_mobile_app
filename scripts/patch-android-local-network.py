#!/usr/bin/env python3
"""Install the app-owned native Android 17 permission bridge in Tauri's generated project."""
import pathlib
import re
import shutil

root = pathlib.Path(__file__).resolve().parent.parent
main = root / "src-tauri/gen/android/app/src/main"
activities = list((main / "java").rglob("MainActivity.kt"))
if len(activities) != 1:
    raise SystemExit("Generate the Android project with tauri android init first.")
shutil.copyfile(root / "src-tauri/android/LocalNetworkPermissionPlugin.kt", activities[0].with_name("LocalNetworkPermissionPlugin.kt"))
manifest = main / "AndroidManifest.xml"
source = manifest.read_text()
for permission in ("ACCESS_LOCAL_NETWORK", "ACCESS_NETWORK_STATE"):
    if f'android.permission.{permission}"' not in source:
        source, count = re.subn(r'(\s*<uses-permission android:name="android.permission.INTERNET"\s*/>)', lambda m: m[0] + f'\n    <uses-permission android:name="android.permission.{permission}" />', source, count=1)
        if count != 1:
            raise SystemExit("Missing INTERNET declaration in generated manifest.")
manifest.write_text(source)
rules = main.parent.parent / "proguard-rules.pro"
source = rules.read_text()
keep = "-keep class com.pollen_robotics.reachy_mini.LocalNetworkPermissionPlugin { *; }"
if keep not in source:
    rules.write_text(source + "\n" + keep + "\n")
