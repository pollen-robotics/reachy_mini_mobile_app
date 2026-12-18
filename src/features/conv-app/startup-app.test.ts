/**
 * The startup-app controller against a scripted JSON-RPC robot: what it reads,
 * what hides it, what a refused or lost change leaves on screen, and what it
 * sends to daemons with and without triggers.
 */
import { describe, expect, it, vi } from 'vitest';

import type { ReachyMiniInstance } from '@/features/robot-session/sdk-types';

import { CONV_APP_NAME } from './client';
import {
  createStartupAppController,
  describeTriggers,
  INITIAL_STARTUP_APP_STATE,
  STARTUP_READ_ATTEMPTS,
  type StartupAppState,
} from './startup-app';

function rpcError(reason: string): Error {
  return Object.assign(new Error(reason), { reason });
}

/**
 * A robot whose startup slot is `startup`, started by `triggers` (absent: a
 * daemon without triggers); `fail` scripts the next answers.
 */
function setup(startup: string | null, triggers?: string[]) {
  const robot = { startup, triggers, fail: [] as Array<Error | undefined> };
  const rpcCall = vi.fn(
    async (method: string, params: { name?: string | null; triggers?: string[] } = {}) => {
      const failure = robot.fail.shift();
      if (failure) throw failure;
      if (method === 'apps.set_startup') {
        robot.startup = params.name ?? null;
        // Like the daemon: no triggers keeps the current ones.
        if (params.triggers) robot.triggers = params.triggers;
      }
      return { name: robot.startup, ...(robot.triggers ? { triggers: robot.triggers } : {}) };
    }
  );
  let state: StartupAppState = INITIAL_STARTUP_APP_STATE;
  const controller = createStartupAppController(
    () => ({ rpcCall }) as unknown as ReachyMiniInstance,
    next => {
      state = next;
    },
    0
  );
  return { robot, rpcCall, controller, state: () => state };
}

describe('reading the setting', () => {
  it('reads the app and what starts it', async () => {
    const t = setup('marionette', ['boot']);
    await t.controller.refresh();
    expect(t.state()).toMatchObject({
      setting: { name: 'marionette', triggers: ['boot'] },
      choosesTriggers: true,
    });
  });

  it('reads an antenna touch, with no choice, from a daemon without triggers', async () => {
    const t = setup(CONV_APP_NAME);
    await t.controller.refresh();
    expect(t.state()).toMatchObject({
      setting: { name: CONV_APP_NAME, triggers: ['antenna'] },
      choosesTriggers: false,
    });
  });

  it('stays hidden on a daemon without the verb, without retrying', async () => {
    const t = setup(null);
    t.robot.fail = [rpcError('method_not_found')];
    await t.controller.refresh();
    expect(t.state().setting).toBeNull();
    expect(t.rpcCall).toHaveBeenCalledTimes(1);
  });

  it('retries a read the link dropped', async () => {
    const t = setup(CONV_APP_NAME, ['antenna']);
    t.robot.fail = [new Error('timed out')];
    await t.controller.refresh();
    expect(t.state().setting?.name).toBe(CONV_APP_NAME);
    expect(t.rpcCall).toHaveBeenCalledTimes(2);
  });

  it('gives up after a few lost reads', async () => {
    const t = setup(CONV_APP_NAME);
    t.robot.fail = Array.from({ length: STARTUP_READ_ATTEMPTS }, () => new Error('closed'));
    await t.controller.refresh();
    expect(t.state().setting).toBeNull();
    expect(t.rpcCall).toHaveBeenCalledTimes(STARTUP_READ_ATTEMPTS);
  });

  it('does not let a slow read overwrite a change made meanwhile', async () => {
    const t = setup(null, ['antenna']);
    await t.controller.refresh();
    const read = t.controller.refresh();
    await t.controller.save('marionette', ['boot']);
    t.robot.startup = null; // what the stale read would have reported
    await read;
    expect(t.state().setting).toEqual({ name: 'marionette', triggers: ['boot'] });
  });
});

describe('changing the setting', () => {
  it('replaces the app and its triggers, and turns it off', async () => {
    const t = setup(CONV_APP_NAME, ['antenna']);
    await t.controller.refresh();
    expect(await t.controller.save('marionette', ['boot', 'antenna'])).toBe(true);
    expect(t.robot).toMatchObject({ startup: 'marionette', triggers: ['boot', 'antenna'] });
    expect(t.state()).toMatchObject({
      setting: { name: 'marionette', triggers: ['boot', 'antenna'] },
      busy: false,
      error: null,
    });

    expect(await t.controller.save(null, [])).toBe(true);
    expect(t.robot.startup).toBeNull();
    expect(t.rpcCall).toHaveBeenLastCalledWith(
      'apps.set_startup',
      { name: null },
      expect.anything()
    );
    expect(t.state().setting?.name).toBeNull();
  });

  it('sends no triggers to a daemon without them', async () => {
    const t = setup(null);
    await t.controller.refresh();
    await t.controller.save('marionette', ['boot']);
    expect(t.rpcCall).toHaveBeenLastCalledWith(
      'apps.set_startup',
      { name: 'marionette' },
      expect.anything()
    );
    expect(t.state().setting).toEqual({ name: 'marionette', triggers: ['antenna'] });
  });

  it('ignores a second change while the first is on its way', async () => {
    const t = setup(null, ['antenna']);
    await t.controller.refresh();
    const first = t.controller.save('marionette', ['boot']);
    expect(t.state().busy).toBe(true);
    expect(await t.controller.save(null, [])).toBe(false);
    await first;
    expect(t.robot.startup).toBe('marionette');
  });

  it('keeps the setting and says why when the robot refuses', async () => {
    const t = setup(null, ['antenna']);
    await t.controller.refresh();
    t.robot.fail = [rpcError('not_installed')];
    expect(await t.controller.save(CONV_APP_NAME, ['antenna'])).toBe(false);
    expect(t.state()).toMatchObject({ setting: { name: null }, busy: false });
    expect(t.state().error).toMatch(/conversation app is not installed/);

    // The next change clears the message.
    await t.controller.save(CONV_APP_NAME, ['antenna']);
    expect(t.state()).toMatchObject({ setting: { name: CONV_APP_NAME }, error: null });
  });

  it('says so when the change is lost on the way', async () => {
    const t = setup('marionette', ['boot']);
    await t.controller.refresh();
    t.robot.fail = [new Error('timed out')];
    expect(await t.controller.save(null, [])).toBe(false);
    expect(t.state()).toMatchObject({ setting: { name: 'marionette' }, busy: false });
    expect(t.state().error).toMatch(/didn't answer/);
  });

  it('does nothing before the setting has been read', async () => {
    const t = setup(null);
    expect(await t.controller.save(CONV_APP_NAME, ['antenna'])).toBe(false);
    expect(t.rpcCall).not.toHaveBeenCalled();
  });
});

describe('describeTriggers', () => {
  it('names each trigger, boot first', () => {
    expect(describeTriggers(['antenna'])).toBe('when its antennas are touched');
    expect(describeTriggers(['boot'])).toBe('when Reachy starts');
    expect(describeTriggers(['antenna', 'boot'])).toBe(
      'when Reachy starts and when its antennas are touched'
    );
  });
});
