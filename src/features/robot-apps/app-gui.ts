/**
 * Where a Python app's own web UI lives, as the phone can open it.
 *
 * An app declares its UI as `custom_app_url`, on the address it binds
 * (`http://0.0.0.0:7860/`). That page is plain HTTP on the robot's LAN: the
 * phone opens it only from the same network, and only by an address that
 * reaches the robot. The phone never learns one from its session (it goes
 * through central), so it tries, in order:
 *
 *   1. `custom_app_lan_url`, the robot's Wi-Fi address as the daemon reads it
 *      (daemons from the relay's LAN-URL change on);
 *   2. the robot address of the WebRTC pair, when the link is a LAN one;
 *   3. `reachy-mini.local`, for older daemons on links that hide the address
 *      (iOS reports none). mDNS may answer for another robot on the same
 *      network, so this one must give back the robot's name.
 *
 * Each candidate is checked against the daemon (`:8000/api/daemon/status`,
 * already allowed in the http scope) rather than the app's own port, which
 * can be anything. The daemon answering on that host means the phone is on
 * the robot's network; the app's server comes up before the app reports
 * running.
 */
import { fetch as tauriFetch } from '@tauri-apps/plugin-http';

import type { TransportKind } from '@/features/robot-session/transport-monitor';

import type { InstalledRobotApp } from './types';

/** The robot's mDNS name. Several robots on one network get suffixes. */
export const ROBOT_MDNS_HOST = 'reachy-mini.local';
const DAEMON_PORT = 8000;
/** A LAN daemon answers in tens of ms; a phone off the network never does. */
export const PROBE_TIMEOUT_MS = 2_500;

/**
 * An app serves its web UI on the host named in its `custom_app_url`.
 * Wildcard hosts listen on every interface, Wi-Fi included: swap them for
 * an address the phone can open. Loopback hosts listen on the robot alone,
 * so nothing off the robot gets in.
 */
const WILDCARD_HOSTS = new Set(['0.0.0.0', '[::]']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** What the session tells us about the robot's network address. */
export interface AppGuiHints {
  /** Kind and robot address of the live WebRTC pair, if any. */
  transport: { kind: TransportKind; remoteIp: string | null } | null;
  /** The robot's name as the phone knows it, to reject a different robot. */
  robotName: string | null;
}

/** What a daemon answered on a candidate host. */
export interface DaemonIdentity {
  robotName: string | null;
  wlanIp: string | null;
}

/** Reads the daemon status on `host`, or `null` when it doesn't answer. */
export type DaemonProbe = (host: string) => Promise<DaemonIdentity | null>;

/** The two URL fields of an installed app this module reads. */
export type AppGuiUrls = Pick<InstalledRobotApp, 'customAppUrl' | 'customAppLanUrl'>;

type CandidateSource = 'daemon' | 'webrtc' | 'mdns';

interface Candidate {
  host: string;
  source: CandidateSource;
}

/** True when the app serves a web UI that a phone on the LAN can reach. */
export function hasAppGui(app: AppGuiUrls | null): boolean {
  if (!app) return false;
  if (app.customAppLanUrl) return true;
  const declared = parseHttpUrl(app.customAppUrl);
  return Boolean(declared && !LOOPBACK_HOSTS.has(declared.hostname));
}

function parseHttpUrl(url: string | null): URL | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * `url` with `host` in place of a wildcard address (`0.0.0.0`). `null` for
 * a loopback address, which only answers on the robot. A URL that already
 * names a real host is returned unchanged.
 */
export function guiUrlOnHost(url: string | null, host: string): string | null {
  const parsed = parseHttpUrl(url);
  if (!parsed) return null;
  if (LOOPBACK_HOSTS.has(parsed.hostname)) return null;
  if (WILDCARD_HOSTS.has(parsed.hostname)) parsed.hostname = host;
  return parsed.toString();
}

/** A private (RFC 1918) IPv4 literal: what a robot on the LAN shows. */
export function isPrivateIpv4(value: string | null): value is string {
  const m = value ? IPV4.exec(value) : null;
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if ([a, b, Number(m[3]), Number(m[4])].some(n => n > 255)) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** Hosts to try, best first, without duplicates. */
export function appGuiCandidates(app: AppGuiUrls, hints: AppGuiHints): Candidate[] {
  const out: Candidate[] = [];
  const add = (host: string | null | undefined, source: CandidateSource) => {
    const usable = host && !WILDCARD_HOSTS.has(host) && !LOOPBACK_HOSTS.has(host);
    if (usable && !out.some(c => c.host === host)) {
      out.push({ host, source });
    }
  };
  add(parseHttpUrl(app.customAppLanUrl)?.hostname, 'daemon');
  const { transport } = hints;
  if (transport?.kind === 'lan' && isPrivateIpv4(transport.remoteIp)) {
    add(transport.remoteIp, 'webrtc');
  }
  add(ROBOT_MDNS_HOST, 'mdns');
  return out;
}

function sameName(a: string | null, b: string | null): boolean {
  if (!a || !b) return true;
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** Reads `/api/daemon/status` on `host` through the Rust HTTP client. */
export const probeDaemon: DaemonProbe = async host => {
  try {
    const resp = await tauriFetch(`http://${host}:${DAEMON_PORT}/api/daemon/status`, {
      method: 'GET',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!resp.ok) return null;
    const body = (await resp.json()) as { robot_name?: unknown; wlan_ip?: unknown };
    return {
      robotName: typeof body.robot_name === 'string' ? body.robot_name : null,
      wlanIp: typeof body.wlan_ip === 'string' ? body.wlan_ip : null,
    };
  } catch {
    return null;
  }
};

/**
 * The URL that opens the app's web UI from this phone, or `null` when the
 * phone can't reach the robot (another network, or no usable address).
 * Probes every candidate at once, so a miss costs one timeout, not three.
 */
export async function resolveAppGuiUrl(
  app: AppGuiUrls,
  hints: AppGuiHints,
  probe: DaemonProbe = probeDaemon
): Promise<string | null> {
  if (!hasAppGui(app)) return null;
  const declared = app.customAppUrl ?? app.customAppLanUrl;
  const candidates = appGuiCandidates(app, hints);
  const answers = await Promise.all(candidates.map(c => probe(c.host)));
  for (let i = 0; i < candidates.length; i += 1) {
    const { host, source } = candidates[i];
    const answer = answers[i];
    if (!answer) continue;
    if (source === 'daemon') return app.customAppLanUrl;
    if (source === 'mdns' && !sameName(answer.robotName, hints.robotName)) continue;
    // Prefer the address over the mDNS name: Android resolves `.local`
    // unreliably, and the in-app browser shows the host in its bar.
    const target = source === 'mdns' && isPrivateIpv4(answer.wlanIp) ? answer.wlanIp : host;
    return guiUrlOnHost(declared, target);
  }
  return null;
}
