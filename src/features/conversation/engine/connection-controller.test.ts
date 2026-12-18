/**
 * Power-off / back teardown: the app running on the robot is stopped (and
 * has exited) before the goto-sleep, and a stop that fails or never answers
 * still lets the teardown reach `stopSession`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CONV_APP_NAME } from '@/features/conv-app/client';
import type { RobotSession } from '@/features/robot-session/RobotSession';
import { SESSION_TIMINGS } from '@/features/robot-session/timings';

import { createConnectionController, type ConnectionController } from './connection-controller';
import { createEngineCore } from './engine-core';

vi.mock('@/features/robot-session/token-hash', () => ({
  consumeTokenFromHash: () => {},
  whenReachyReady: async () => {},
}));
vi.mock('@/features/robot-session/background-resilience', () => ({
  installBackgroundResilience: () => () => {},
}));
vi.mock('@/features/robot-session/sdk-placeholder-audio', () => ({
  installPlaceholderAudioReaper: () => {},
}));
vi.mock('@/features/robot-session/connection-journal', () => ({
  recordConnectionEvent: () => {},
}));
vi.mock('@/shared/platform', () => ({ getPlatform: () => 'browser' }));
vi.mock('./robot-events', () => ({ wireRobotEvents: () => {} }));

const OTHER_APP = 'reachy_mini_clock';

type Slot = { state: string; name: string } | null;

/**
 * A robot with one app slot. `apps.stop` runs `stopBehaviour`, which by
 * default frees the slot at once; `log` records the calls whose order the
 * tests check.
 */
function fakeRobot(log: string[], initial: Slot) {
  let slot: Slot = initial;
  const free = (): void => {
    slot = null;
    log.push('exited');
  };
  let stopBehaviour: () => Promise<void> = async () => free();
  const robot = {
    state: 'connected',
    isAuthenticated: false,
    authenticate: vi.fn(async () => false),
    rpcCall: vi.fn(async (method: string) => {
      if (method === 'apps.status') {
        return slot ? { state: slot.state, info: { name: slot.name } } : { state: 'idle', info: null };
      }
      if (method === 'apps.stop') {
        log.push('apps.stop');
        return stopBehaviour();
      }
      throw Object.assign(new Error(`unexpected ${method}`), { reason: 'method_not_found' });
    }),
    stopSession: vi.fn(async () => {
      log.push('stopSession');
    }),
  };
  return {
    robot,
    free,
    onStop(behaviour: () => Promise<void>) {
      stopBehaviour = behaviour;
    },
  };
}

async function bootController(robot: object, log: string[]): Promise<ConnectionController> {
  vi.stubGlobal('window', {
    ReachyMini: class {
      constructor() {
        return robot;
      }
    },
  });
  const session = {
    attachRobot: vi.fn(),
    guard: { expectedStop: async (fn: () => Promise<unknown>) => void (await fn()) },
    isEstablished: vi.fn(() => true),
    setEstablished: vi.fn(),
    sleepAndDisable: vi.fn(async () => {
      log.push('sleep');
    }),
  };
  const controller = createConnectionController({
    core: createEngineCore({
      initialConnectionState: 'connecting',
      convoActiveRequested: false,
      connectionLabel: null,
      conversationLabel: null,
    }),
    session: session as unknown as RobotSession,
    preselectedRobotId: null,
    emitConnectionAttempt: vi.fn(),
    emitBringUpPhase: vi.fn(),
    emitErrorMessage: vi.fn(),
    emitDaemonVersion: vi.fn(),
    onConnectionLive: vi.fn(async () => {}),
    onConnectionLost: vi.fn(async () => {
      log.push('pipeline');
    }),
    applyMicMuted: vi.fn(),
  });
  // Boot only creates the SDK ref here: `authenticate()` answers false.
  await controller.start().bootChain;
  return controller;
}

/** Run `teardown` under fake timers; resolves with whether it finished within `withinMs`. */
async function teardownWithin(
  controller: ConnectionController,
  withinMs: number,
  opts?: { keepRobotApp?: boolean }
): Promise<boolean> {
  let finished = false;
  void controller.teardown(opts).then(() => {
    finished = true;
  });
  await vi.advanceTimersByTimeAsync(withinMs);
  return finished;
}

describe('teardown on power-off', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('__APP_VERSION__', 'test');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('stops an app running on the robot before putting it to sleep', async () => {
    const log: string[] = [];
    const { robot } = fakeRobot(log, { state: 'running', name: OTHER_APP });
    const controller = await bootController(robot, log);

    expect(await teardownWithin(controller, 5_000)).toBe(true);

    expect(log).toEqual(['pipeline', 'apps.stop', 'exited', 'sleep', 'stopSession']);
  });

  it('still stops the conversation app', async () => {
    const log: string[] = [];
    const { robot } = fakeRobot(log, { state: 'running', name: CONV_APP_NAME });
    const controller = await bootController(robot, log);

    expect(await teardownWithin(controller, 5_000)).toBe(true);

    expect(log).toEqual(['pipeline', 'apps.stop', 'exited', 'sleep', 'stopSession']);
  });

  it('waits for an app already stopping to exit, without stopping it again', async () => {
    const log: string[] = [];
    const { robot, free } = fakeRobot(log, { state: 'stopping', name: CONV_APP_NAME });
    setTimeout(free, 3_000);
    const controller = await bootController(robot, log);

    expect(await teardownWithin(controller, 10_000)).toBe(true);

    expect(log).toEqual(['pipeline', 'exited', 'sleep', 'stopSession']);
  });

  it('sleeps straight away when nothing runs', async () => {
    const log: string[] = [];
    const { robot } = fakeRobot(log, null);
    const controller = await bootController(robot, log);

    expect(await teardownWithin(controller, 5_000)).toBe(true);

    expect(log).toEqual(['pipeline', 'sleep', 'stopSession']);
  });

  it('sleeps once a stuck app is killed, after the stop call gave up', async () => {
    const log: string[] = [];
    const { robot, free, onStop } = fakeRobot(log, { state: 'running', name: OTHER_APP });
    // The SDK times the call out at 15 s; the daemon kills the app at 20 s.
    onStop(
      () =>
        new Promise<void>((_, reject) => {
          setTimeout(() => reject(new Error('rpc timeout')), 15_000);
          setTimeout(free, 20_000);
        })
    );
    const controller = await bootController(robot, log);

    expect(await teardownWithin(controller, SESSION_TIMINGS.appExitWaitMs + 3_000)).toBe(true);

    expect(log).toEqual(['pipeline', 'apps.stop', 'exited', 'sleep', 'stopSession']);
  });

  it('still completes when the stop never answers', async () => {
    const log: string[] = [];
    const { robot, onStop } = fakeRobot(log, { state: 'running', name: OTHER_APP });
    onStop(() => new Promise<void>(() => {}));
    const controller = await bootController(robot, log);

    expect(await teardownWithin(controller, SESSION_TIMINGS.appExitWaitMs + 3_000)).toBe(true);

    // The app still holds the motors: the phone does not fight it.
    expect(log).toEqual(['pipeline', 'apps.stop', 'stopSession']);
  });

  it('does not wait on a daemon that refuses the stop', async () => {
    const log: string[] = [];
    const { robot, onStop } = fakeRobot(log, { state: 'running', name: OTHER_APP });
    onStop(async () => {
      throw Object.assign(new Error('Method not found'), { reason: 'method_not_found' });
    });
    const controller = await bootController(robot, log);

    expect(await teardownWithin(controller, 5_000)).toBe(true);

    expect(log).toEqual(['pipeline', 'apps.stop', 'stopSession']);
  });

  it('leaves the app running when the link was lost', async () => {
    const log: string[] = [];
    const { robot } = fakeRobot(log, { state: 'running', name: OTHER_APP });
    const controller = await bootController(robot, log);

    expect(await teardownWithin(controller, 5_000, { keepRobotApp: true })).toBe(true);

    expect(log).toEqual(['pipeline', 'stopSession']);
  });
});
