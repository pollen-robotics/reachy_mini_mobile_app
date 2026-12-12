import { invoke } from '@tauri-apps/api/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSetupLanPermissionRequest, setupLanPermissionMessage } from './setupLanPermission';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

describe('Android setup local-network permission', () => {
  const nativeRequest = vi.mocked(invoke);
  beforeEach(() => nativeRequest.mockReset());

  it('awaits one native prompt when setup actions overlap, then rechecks on retry', async () => {
    let respond!: (result: { status: string }) => void;
    nativeRequest.mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }));
    nativeRequest.mockResolvedValueOnce({ status: 'granted' });
    const request = createSetupLanPermissionRequest();
    const first = request();
    expect(request()).toBe(first);
    expect(nativeRequest).toHaveBeenCalledExactlyOnceWith('prepare_local_connection');
    respond({ status: 'denied' });
    await expect(first).resolves.toBe('denied');
    await expect(request()).resolves.toBe('granted');
    expect(nativeRequest).toHaveBeenCalledTimes(2);
  });

  it('reports bridge failure as recoverable and does not cache it', async () => {
    nativeRequest.mockRejectedValueOnce(new Error('bridge unavailable'));
    nativeRequest.mockResolvedValueOnce({ status: 'notRequired' });
    const request = createSetupLanPermissionRequest();
    await expect(request()).resolves.toBe('unavailable');
    await expect(request()).resolves.toBe('notRequired');
  });

  it('permits a granted or unnecessary permission and distinguishes recovery paths', () => {
    expect(setupLanPermissionMessage('granted')).toBeNull();
    expect(setupLanPermissionMessage('notRequired')).toBeNull();
    expect(setupLanPermissionMessage('denied')).toContain('allow Nearby devices');
    expect(setupLanPermissionMessage('denied')).not.toContain('Settings');
    expect(setupLanPermissionMessage('settingsRequired')).toContain('Settings › Apps');
    expect(setupLanPermissionMessage('unavailable')).toContain('Try again');
  });
});
