/**
 * The conversation app's version and update state, as the About panel shows it.
 *
 * The daemon checks the installed app against its Hugging Face Space
 * (`apps.check_update`) and runs updates in the background (`apps.update`),
 * so the phone only polls. Daemons without these verbs read as `unknown`.
 */
import { useCallback, useEffect, useState } from 'react';

import type { ReachyMiniInstance } from '@/features/robot-session/sdk-types';

import { createConvAppClient, type ConvAppClient } from './client';

export type ConvAppUpdateState =
  | 'unknown'
  | 'not-installed'
  | 'up-to-date'
  | 'available'
  | 'updating'
  | 'failed';

export interface ConvAppUpdateView {
  state: ConvAppUpdateState;
  version: string | null;
}

const POLL_MS = 3000;
/** Consecutive unanswered polls tolerated mid-update: the robot is busy installing. */
const MAX_FAILED_READS = 5;
const UNKNOWN: ConvAppUpdateView = { state: 'unknown', version: null };
const defaultSleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** Read the daemon's view once. Any error (old daemon, offline) is `unknown`. */
export async function readUpdateState(client: ConvAppClient): Promise<ConvAppUpdateView> {
  try {
    const s = await client.checkConvAppUpdate();
    const version = s.version ?? null;
    if (s.updating) return { state: 'updating', version };
    if (s.error) return { state: 'failed', version };
    if (!s.installed) return { state: 'not-installed', version };
    return { state: s.update_available ? 'available' : 'up-to-date', version };
  } catch {
    return UNKNOWN;
  }
}

/**
 * Start an update, then poll until the daemon reports it finished.
 *
 * `beforeUpdate` runs first: the update stops the app on the robot, so a live
 * conversation has to be stopped through the engine, or the Talk tab keeps
 * following a conversation that is gone.
 */
export async function runUpdate(
  client: ConvAppClient,
  current: ConvAppUpdateView,
  onView: (view: ConvAppUpdateView) => void,
  sleep: (ms: number) => Promise<void> = defaultSleep,
  beforeUpdate?: () => Promise<void>
): Promise<ConvAppUpdateView> {
  onView({ ...current, state: 'updating' });
  try {
    await beforeUpdate?.();
    await client.updateConvApp();
  } catch {
    const failed = { ...current, state: 'failed' as const };
    onView(failed);
    return failed;
  }
  const view = await pollUntilDone(client, current, sleep);
  onView(view);
  return view;
}

/**
 * First read when the panel opens. An update still running (the panel was
 * left and reopened mid-update) is followed to its end, not left spinning.
 */
export async function loadUpdateState(
  client: ConvAppClient,
  onView: (view: ConvAppUpdateView) => void,
  sleep: (ms: number) => Promise<void> = defaultSleep
): Promise<void> {
  const view = await readUpdateState(client);
  onView(view);
  if (view.state === 'updating') onView(await pollUntilDone(client, view, sleep));
}

/** Poll until the daemon reports the update over. */
async function pollUntilDone(
  client: ConvAppClient,
  current: ConvAppUpdateView,
  sleep: (ms: number) => Promise<void>
): Promise<ConvAppUpdateView> {
  let view: ConvAppUpdateView = { ...current, state: 'updating' };
  let failedReads = 0;
  while (view.state === 'updating') {
    await sleep(POLL_MS);
    const next = await readUpdateState(client);
    if (next.state === 'unknown') {
      // An unanswered poll is not the end of the update: keep the spinner
      // and ask again, a few times, before giving up on knowing.
      failedReads += 1;
      if (failedReads <= MAX_FAILED_READS) continue;
    } else {
      failedReads = 0;
    }
    // The daemon leaves the version out mid-update; keep showing the old one.
    view = { ...next, version: next.version ?? current.version };
  }
  return view;
}

/**
 * `stopConversation`, when given, is awaited before an update starts; pass it
 * while a conversation is live.
 */
export function useConvAppUpdate(
  getRobot: () => ReachyMiniInstance | null,
  enabled: boolean,
  stopConversation?: () => Promise<void>
) {
  const [view, setView] = useState<ConvAppUpdateView>(UNKNOWN);

  useEffect(() => {
    const robot = getRobot();
    if (!enabled || !robot) return;
    let cancelled = false;
    void loadUpdateState(createConvAppClient(robot), v => {
      if (!cancelled) setView(v);
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, getRobot]);

  const update = useCallback(() => {
    const robot = getRobot();
    if (robot)
      void runUpdate(createConvAppClient(robot), view, setView, undefined, stopConversation);
  }, [getRobot, view, stopConversation]);

  return { ...view, update };
}
