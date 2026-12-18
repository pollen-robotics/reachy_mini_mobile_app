/**
 * Who is driving the robot right now.
 *
 * The phone wakes the robot at bring-up and plays a goto-sleep on the way out.
 * Both command the motor bus, so both have to stand down when a Hub app is
 * driving: the app and the phone would otherwise fight over the same joints.
 *
 * The answer is advisory, so every failure reads as "nobody else": a daemon
 * that cannot say is not a reason to leave the robot awake and unposed.
 *
 * Power-off is the one place the phone takes the robot back from any app
 * (`stopRunningApp`).
 */
import { rpcErrorReason, type ReachyMiniInstance } from '@/features/robot-session/sdk-types';

import { CONV_APP_NAME, createConvAppClient, type CurrentAppStatus } from './client';

const STATUS_TIMEOUT_MS = 2_000;

/** `apps.status`, or `null` when it does not answer in time. Rejects on error. */
function readStatus(robot: ReachyMiniInstance): Promise<CurrentAppStatus | null> {
  return Promise.race([
    createConvAppClient(robot).getCurrentAppStatus(),
    new Promise<null>(resolve => setTimeout(() => resolve(null), STATUS_TIMEOUT_MS)),
  ]);
}

/** True while an app holds the slot, the motors included: also while it stops. */
function holdsSlot(app: CurrentAppStatus | null): app is CurrentAppStatus {
  return (
    app !== null && (app.state === 'running' || app.state === 'starting' || app.state === 'stopping')
  );
}

/** The app the robot runs or is starting, or `null` (idle, timeout, error). */
async function readActiveApp(robot: ReachyMiniInstance): Promise<CurrentAppStatus | null> {
  try {
    const app = await readStatus(robot);
    if (!app) return null;
    return app.state === 'running' || app.state === 'starting' ? app : null;
  } catch (err) {
    console.warn('[conv-app] could not read who holds the robot:', err);
    return null;
  }
}

export async function isAnotherAppDrivingRobot(robot: ReachyMiniInstance): Promise<boolean> {
  const app = await readActiveApp(robot);
  // Our own conversation app is stopped by the teardown that precedes both
  // guards, and it does not hold the motors the way a Hub app does.
  return app !== null && app.info?.name !== CONV_APP_NAME;
}

/**
 * Name of the app other than the conversation that runs on the robot, or
 * `null`. For callers that have to name it to the user before taking the
 * motors from it.
 */
export async function getOtherRunningAppName(robot: ReachyMiniInstance): Promise<string | null> {
  const app = await readActiveApp(robot);
  if (app === null) return null;
  const name = app.info?.name ?? null;
  return name === CONV_APP_NAME ? null : (name ?? 'another app');
}

/**
 * True when any app, the conversation app included, runs on the robot. The
 * bring-up wake asks this rather than `isAnotherAppDrivingRobot`: at connect
 * nothing has been torn down yet, and the conversation app may be running
 * because the robot started it by itself (antenna touch, see `startup-app.ts`).
 */
export async function isAnyAppDrivingRobot(robot: ReachyMiniInstance): Promise<boolean> {
  return (await readActiveApp(robot)) !== null;
}

/**
 * Resolve once the app `name` no longer holds the robot (not running,
 * starting or stopping), or after `timeoutMs`. An unreadable status counts
 * as gone: this only orders the caller after the app's exit, it must not
 * hold a teardown on a robot that stopped answering.
 */
export async function waitForAppExit(
  robot: ReachyMiniInstance,
  name: string | null,
  timeoutMs: number,
  pollMs = 500
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let app: CurrentAppStatus | null;
    try {
      app = await readStatus(robot);
    } catch {
      return;
    }
    if (!holdsSlot(app) || (app.info?.name ?? null) !== name) return;
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
}

/**
 * Power-off: stop whatever app holds the robot (the conversation, the
 * startup app the robot launched by itself, one started from the Apps tab)
 * and resolve once it has left the slot. "Off" means off: an app left
 * running keeps going with its motors cut by the goto-sleep that follows.
 * The robot's startup trigger can start it again.
 *
 * The wait matters as much as the stop: the daemon puts the robot back in
 * its zero pose (motors on) once the app has exited, which can be after the
 * stop call gave up (a stuck app is only force-killed at 20 s). A goto-sleep
 * played before that reset is undone, and Reachy stays awake.
 *
 * Bounded by `timeoutMs` in all, and never throws: a failed stop, a daemon
 * without `apps.stop` or a robot that stopped answering must not hold the
 * power-off. A stop the robot answered with an error ends it at once (old
 * daemon, nothing running): no exit is under way to wait for. A stop that
 * timed out may still be under way, so its exit is still awaited.
 */
export async function stopRunningApp(
  robot: ReachyMiniInstance,
  timeoutMs: number,
  pollMs = 500
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let app: CurrentAppStatus | null;
  try {
    app = await readStatus(robot);
  } catch (err) {
    console.warn('[conv-app] power-off: could not read which app runs:', err);
    return;
  }
  if (!holdsSlot(app)) return;
  const name = app.info?.name ?? null;
  // An app already stopping (the conversation, stopped by the pipeline
  // teardown just before) only needs its exit awaited.
  if (app.state !== 'stopping') {
    const budget = Math.max(0, deadline - Date.now());
    try {
      await Promise.race([
        createConvAppClient(robot).stopCurrentApp(),
        new Promise<void>(resolve => setTimeout(resolve, budget)),
      ]);
    } catch (err) {
      const reason = rpcErrorReason(err);
      console.warn(`[conv-app] power-off: stopping ${name ?? 'the app'} failed (${reason ?? 'no answer'}):`, err);
      if (reason !== undefined) return;
    }
  }
  await waitForAppExit(robot, name, deadline - Date.now(), pollMs);
}

/** True when the robot is running (or starting) the conversation app. */
export async function isConvAppRunning(robot: ReachyMiniInstance): Promise<boolean> {
  const app = await readActiveApp(robot);
  return app?.info?.name === CONV_APP_NAME;
}
