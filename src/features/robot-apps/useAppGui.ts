/**
 * React binding of `resolveAppGuiUrl`: finds, while an app runs, the URL
 * that opens its web UI from this phone.
 */
import { useCallback, useEffect, useState } from 'react';

import { type AppGuiHints, hasAppGui, resolveAppGuiUrl } from './app-gui';
import type { InstalledRobotApp } from './types';

export type AppGuiState =
  /** The app serves no web UI, or isn't running. */
  | { status: 'none' }
  /** Looking for the robot on this phone's network. */
  | { status: 'checking' }
  | { status: 'ready'; url: string }
  /** The phone can't reach the robot: not on its network. */
  | { status: 'unreachable' };

export interface AppGuiHandle {
  state: AppGuiState;
  /** Look again, e.g. after the user joined the robot's Wi-Fi. */
  retry: () => void;
}

export function useAppGui(
  app: InstalledRobotApp | null,
  running: boolean,
  { transport, robotName }: AppGuiHints
): AppGuiHandle {
  const enabled = running && hasAppGui(app);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ key: string; url: string | null } | null>(null);

  // Only what changes the answer re-runs the probe: the RTT and bitrate
  // ticks of the transport don't.
  const name = app?.name ?? null;
  const declared = app?.customAppUrl ?? null;
  const lanUrl = app?.customAppLanUrl ?? null;
  const lanIp = transport?.kind === 'lan' ? transport.remoteIp : null;
  const key = `${name}|${declared}|${lanUrl}|${lanIp}|${robotName}|${attempt}`;

  useEffect(() => {
    if (!enabled || !name) return;
    let cancelled = false;
    const urls = { customAppUrl: declared, customAppLanUrl: lanUrl };
    void resolveAppGuiUrl(urls, {
      transport: lanIp ? { kind: 'lan', remoteIp: lanIp } : null,
      robotName,
    }).then(url => {
      if (!cancelled) setResult({ key, url });
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, key, name, declared, lanUrl, lanIp, robotName]);

  const retry = useCallback(() => setAttempt(n => n + 1), []);

  let state: AppGuiState;
  if (!enabled) state = { status: 'none' };
  else if (result?.key !== key) state = { status: 'checking' };
  else if (result.url) state = { status: 'ready', url: result.url };
  else state = { status: 'unreachable' };
  return { state, retry };
}
