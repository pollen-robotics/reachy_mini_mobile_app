import { invoke } from '@tauri-apps/api/core';

import { getPlatform } from '@/shared/platform';

/**
 * Open a page in the system's in-app browser: an `SFSafariViewController`
 * sheet on iOS, a Custom Tab on Android (plugin
 * `src-tauri/plugins/tauri-plugin-in-app-browser`). The user stays in the
 * app and closes the page with Done / ×.
 *
 * Used for pages the app's WebView can't show: a Python app's web UI is
 * plain HTTP on the robot's LAN, which iOS blocks as mixed content and
 * Android release builds refuse as cleartext traffic.
 *
 * Desktop and plain-browser dev builds have no in-app browser: they get a
 * new window, which is enough to try a page out.
 */
export async function openInAppBrowser(url: string): Promise<void> {
  const platform = getPlatform();
  if (platform === 'ios' || platform === 'android') {
    await invoke('plugin:in-app-browser|open', { url });
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}
