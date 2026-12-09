/**
 * The conversation-app client's wire contract.
 *
 * These tests pin the method names, payload shapes and timeouts the robot
 * expects. Getting one wrong fails at runtime on a real robot only, so the
 * mapping is worth pinning here rather than discovering on device.
 */
import { describe, expect, it, vi } from 'vitest';

import type { ReachyMiniInstance } from '@/features/robot-session/sdk-types';

import { CONV_APP_NAME, createConvAppClient } from './client';

function robotReturning(result: unknown) {
  const rpcCall = vi.fn().mockResolvedValue(result);
  const onNotification = vi.fn().mockReturnValue(() => {});
  return {
    client: createConvAppClient({ rpcCall, onNotification } as unknown as ReachyMiniInstance),
    rpcCall,
    onNotification,
  };
}

describe('app lifecycle', () => {
  it('starts the conversation app by name, allowing for a cold start', async () => {
    const { client, rpcCall } = robotReturning({});
    await client.startConvApp();
    expect(rpcCall).toHaveBeenCalledWith(
      'apps.start',
      { name: CONV_APP_NAME },
      { timeoutMs: 60_000 }
    );
  });

  it('installs with a timeout long enough for a first Hub download', async () => {
    const { client, rpcCall } = robotReturning({ installed: true });
    await client.installConvApp();
    expect(rpcCall).toHaveBeenCalledWith(
      'apps.install',
      { name: CONV_APP_NAME },
      { timeoutMs: 900_000 }
    );
  });

  it('stops the conversation app when it is the one running', async () => {
    const { client, rpcCall } = robotReturning({ state: 'running', info: { name: CONV_APP_NAME } });
    await client.stopConvApp();
    expect(rpcCall).toHaveBeenLastCalledWith('apps.stop', {}, { timeoutMs: 15_000 });
  });

  it('leaves any other app running', async () => {
    const { client, rpcCall } = robotReturning({ state: 'running', info: { name: 'marionette' } });
    await client.stopConvApp();
    expect(rpcCall).not.toHaveBeenCalledWith('apps.stop', expect.anything(), expect.anything());
  });

  it('reads and sets the daemon startup app by name', async () => {
    const { client, rpcCall } = robotReturning({ name: CONV_APP_NAME });
    // A daemon without triggers answers with the name only.
    expect(await client.getStartupApp()).toEqual({ name: CONV_APP_NAME });
    expect(rpcCall).toHaveBeenCalledWith('apps.get_startup', {}, { timeoutMs: 15_000 });

    await client.setStartupApp(CONV_APP_NAME);
    expect(rpcCall).toHaveBeenCalledWith(
      'apps.set_startup',
      { name: CONV_APP_NAME },
      { timeoutMs: 15_000 }
    );
    await client.setStartupApp(null);
    expect(rpcCall).toHaveBeenCalledWith('apps.set_startup', { name: null }, { timeoutMs: 15_000 });

    rpcCall.mockResolvedValueOnce({ name: null });
    expect(await client.getStartupApp()).toEqual({ name: null });
  });

  it('reads and sets what starts the startup app', async () => {
    const { client, rpcCall } = robotReturning({ name: 'marionette', triggers: ['boot'] });
    expect(await client.getStartupApp()).toEqual({ name: 'marionette', triggers: ['boot'] });

    await client.setStartupApp(CONV_APP_NAME, ['antenna']);
    expect(rpcCall).toHaveBeenCalledWith(
      'apps.set_startup',
      { name: CONV_APP_NAME, triggers: ['antenna'] },
      { timeoutMs: 15_000 }
    );
  });
});

describe('conversation control', () => {
  it('sends the new mic state and returns what the robot confirmed', async () => {
    const { client, rpcCall } = robotReturning({ muted: false });
    await expect(client.setMicMuted(false)).resolves.toBe(false);
    expect(rpcCall).toHaveBeenCalledWith('conversation.mic', { muted: false });
  });

  it('propagates a JSON-RPC rejection with its reason', async () => {
    const error = Object.assign(new Error('no app is running'), { reason: 'not_running' });
    const rpcCall = vi.fn().mockRejectedValue(error);
    const client = createConvAppClient({
      rpcCall,
      onNotification: vi.fn(),
    } as unknown as ReachyMiniInstance);
    await expect(client.getStatus()).rejects.toMatchObject({ reason: 'not_running' });
  });

  it('subscribes to notifications through the SDK', () => {
    const { client, onNotification } = robotReturning(null);
    const handler = vi.fn();
    client.on('conversation.turn', handler);
    expect(onNotification).toHaveBeenCalledWith('conversation.turn', handler);
  });
});
