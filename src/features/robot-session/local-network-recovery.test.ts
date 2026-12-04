import { describe, expect, it } from 'vitest';
import { getLocalNetworkHelp, isLocalNetworkFailureCandidate, shouldSuggestLocalNetwork } from './local-network-recovery';
import { SessionTransportTimeout } from './start-session';

describe('permission guidance after connecting', () => {
  it.each([
    [true, false, new SessionTransportTimeout('Timed out before ICE connected'), true],
    [true, false, new Error('net::ERR_LOCAL_NETWORK_PERMISSION_MISSING'), true],
    [true, false, null, false],
    [true, false, new Error('Robot is in use'), false],
    [true, false, new Error('Timed out after ICE connected'), false],
    [true, true, new SessionTransportTimeout('Dropped relay'), false],
    [false, false, new SessionTransportTimeout('Timed out with permission'), false],
  ] as const)('denial %s, reached ready %s, error %s → %s', (denied, ready, error, expected) => {
    expect(shouldSuggestLocalNetwork(denied, ready, isLocalNetworkFailureCandidate(error))).toBe(expected);
  });
});

describe('permission recovery copy', () => {
  it('offers the retry without Settings instructions after a soft denial', () => {
    const help = getLocalNetworkHelp('denied');
    expect(help.canPrompt).toBe(true);
    expect(help.message).not.toContain('Settings');
  });

  it('shows the Settings path without a no-op retry after a hard denial', () => {
    const help = getLocalNetworkHelp('settingsRequired');
    expect(help.canPrompt).toBe(false);
    expect(help.message).toContain('Settings › Apps › Reachy Mini › Permissions');
  });
});
