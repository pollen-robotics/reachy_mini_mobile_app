import { describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/plugin-http', () => ({ fetch: vi.fn() }));

import {
  type AppGuiHints,
  type DaemonIdentity,
  appGuiCandidates,
  guiUrlOnHost,
  hasAppGui,
  isPrivateIpv4,
  resolveAppGuiUrl,
  ROBOT_MDNS_HOST,
} from './app-gui';

const OLD_DAEMON = { customAppUrl: 'http://0.0.0.0:7860/', customAppLanUrl: null };
const NEW_DAEMON = {
  customAppUrl: 'http://0.0.0.0:7860/',
  customAppLanUrl: 'http://192.168.1.95:7860/',
};
/** Bound to loopback: the daemon gives no LAN URL, and none works. */
const LOOPBACK_APP = { customAppUrl: 'http://127.0.0.1:8042', customAppLanUrl: null };
const NO_HINTS: AppGuiHints = { transport: null, robotName: null };
const LAN: AppGuiHints = {
  transport: { kind: 'lan', remoteIp: '192.168.1.95' },
  robotName: 'Minifougnet',
};

/** A probe answering only on the given hosts. */
function probeOn(answers: Record<string, DaemonIdentity>) {
  return vi.fn(async (host: string) => answers[host] ?? null);
}

describe('guiUrlOnHost', () => {
  it('swaps a wildcard address', () => {
    expect(guiUrlOnHost('http://0.0.0.0:7860/', '10.0.0.5')).toBe('http://10.0.0.5:7860/');
    expect(guiUrlOnHost('http://0.0.0.0:8042/settings?a=1', '10.0.0.5')).toBe(
      'http://10.0.0.5:8042/settings?a=1'
    );
    expect(guiUrlOnHost('http://[::]:7860/', '10.0.0.5')).toBe('http://10.0.0.5:7860/');
  });

  it('has no URL for a loopback address, which only answers on the robot', () => {
    expect(guiUrlOnHost('http://localhost:8042/settings?a=1', '10.0.0.5')).toBeNull();
    expect(guiUrlOnHost('http://127.0.0.1:8042/', '10.0.0.5')).toBeNull();
    expect(guiUrlOnHost('http://[::1]:7860/', '10.0.0.5')).toBeNull();
  });

  it('keeps a real host and rejects what is not an http URL', () => {
    expect(guiUrlOnHost('http://reachy-mini.local:7860/', '10.0.0.5')).toBe(
      'http://reachy-mini.local:7860/'
    );
    expect(guiUrlOnHost('ftp://0.0.0.0/', '10.0.0.5')).toBeNull();
    expect(guiUrlOnHost('nope', '10.0.0.5')).toBeNull();
    expect(guiUrlOnHost(null, '10.0.0.5')).toBeNull();
  });
});

describe('isPrivateIpv4', () => {
  it.each([
    ['192.168.1.95', true],
    ['10.2.3.4', true],
    ['172.16.0.1', true],
    ['172.32.0.1', false],
    ['8.8.8.8', false],
    ['192.168.1.300', false],
    ['abcd.local', false],
    [null, false],
  ])('%s -> %s', (value, expected) => {
    expect(isPrivateIpv4(value)).toBe(expected);
  });
});

describe('appGuiCandidates', () => {
  it('orders daemon, WebRTC, then mDNS, without duplicates', () => {
    expect(appGuiCandidates(NEW_DAEMON, LAN)).toEqual([
      { host: '192.168.1.95', source: 'daemon' },
      { host: ROBOT_MDNS_HOST, source: 'mdns' },
    ]);
  });

  it('ignores a WebRTC address off the LAN', () => {
    const relayed: AppGuiHints = {
      transport: { kind: 'relay', remoteIp: '192.168.1.95' },
      robotName: null,
    };
    expect(appGuiCandidates(OLD_DAEMON, relayed)).toEqual([
      { host: ROBOT_MDNS_HOST, source: 'mdns' },
    ]);
  });
});

describe('hasAppGui', () => {
  it('needs one of the two URLs', () => {
    expect(hasAppGui(OLD_DAEMON)).toBe(true);
    expect(hasAppGui({ customAppUrl: null, customAppLanUrl: null })).toBe(false);
    expect(hasAppGui(null)).toBe(false);
  });

  it('is false for a UI bound to loopback', () => {
    expect(hasAppGui(LOOPBACK_APP)).toBe(false);
  });
});

describe('resolveAppGuiUrl', () => {
  it("uses the daemon's LAN URL when the daemon answers there", async () => {
    const probe = probeOn({ '192.168.1.95': { robotName: 'Minifougnet', wlanIp: null } });
    await expect(resolveAppGuiUrl(NEW_DAEMON, NO_HINTS, probe)).resolves.toBe(
      'http://192.168.1.95:7860/'
    );
  });

  it('falls back to the WebRTC address on an old daemon', async () => {
    const probe = probeOn({ '192.168.1.95': { robotName: null, wlanIp: null } });
    await expect(resolveAppGuiUrl(OLD_DAEMON, LAN, probe)).resolves.toBe(
      'http://192.168.1.95:7860/'
    );
  });

  it('falls back to mDNS, and opens the address the daemon reports', async () => {
    const probe = probeOn({
      [ROBOT_MDNS_HOST]: { robotName: 'minifougnet', wlanIp: '192.168.1.97' },
    });
    await expect(
      resolveAppGuiUrl(OLD_DAEMON, { transport: null, robotName: 'Minifougnet' }, probe)
    ).resolves.toBe('http://192.168.1.97:7860/');
  });

  it('keeps the mDNS name when the daemon reports no address', async () => {
    const probe = probeOn({ [ROBOT_MDNS_HOST]: { robotName: null, wlanIp: null } });
    await expect(resolveAppGuiUrl(OLD_DAEMON, NO_HINTS, probe)).resolves.toBe(
      'http://reachy-mini.local:7860/'
    );
  });

  it('refuses another robot answering on mDNS', async () => {
    const probe = probeOn({ [ROBOT_MDNS_HOST]: { robotName: 'Other', wlanIp: '192.168.1.50' } });
    await expect(
      resolveAppGuiUrl(OLD_DAEMON, { transport: null, robotName: 'Minifougnet' }, probe)
    ).resolves.toBeNull();
  });

  it('is null off the robot network, after probing every candidate at once', async () => {
    const probe = probeOn({});
    await expect(resolveAppGuiUrl(NEW_DAEMON, LAN, probe)).resolves.toBeNull();
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('is null for a UI bound to loopback, without probing', async () => {
    const probe = probeOn({ '192.168.1.95': { robotName: null, wlanIp: null } });
    await expect(resolveAppGuiUrl(LOOPBACK_APP, LAN, probe)).resolves.toBeNull();
    expect(probe).not.toHaveBeenCalled();
  });

  it('is null for an app without a web UI, without probing', async () => {
    const probe = probeOn({});
    await expect(
      resolveAppGuiUrl({ customAppUrl: null, customAppLanUrl: null }, LAN, probe)
    ).resolves.toBeNull();
    expect(probe).not.toHaveBeenCalled();
  });
});
