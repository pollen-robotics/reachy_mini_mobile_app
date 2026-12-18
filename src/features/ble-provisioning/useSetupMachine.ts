/**
 * First-time setup state machine.
 *
 * Drives the BLE Wi-Fi provisioning wizard end to end:
 *
 *   scanning → connecting → pin → authenticating → wifi-scanning → wifi-pick
 *     → wifi-connecting → [updating-robot] → linking-account → central-waiting
 *     → done
 *
 * `updating-robot` only shows when the robot's daemon is behind the latest
 * release: it is updated before sign-in so sign-in runs once, on the latest
 * daemon (see `robotUpdate.ts`).
 *
 * Account linking (robot-side HF OAuth) is the last human step: once the robot
 * registers on central the flow settles to sleep and finishes. Naming the robot
 * now happens in the first wake-up wizard (over the live session), not here, so
 * the BLE flow ends the moment the robot is online. The "settle to sleep" end
 * cue still plays on the way to `done` so the wake-up wizard's "Tuck Me In"
 * step starts from a robot placed exactly in its sleep pose.
 *
 * Any step can fail into `error` with a `recoverPhase` so "Try again" bounces
 * the user to the right step instead of restarting the whole flow.
 *
 * The transport + crypto live in `features/ble/bleWifi.ts` (battle-tested on
 * real hardware); the typed protocol in `./protocol.ts`. This hook owns the
 * orchestration, the React state, and the central-listing handoff.
 *
 * Concurrency: every long async chain captures a `runId`. `cancel()`, `retry()`
 * and a fresh device selection bump the id, so a stale loop (e.g. a Wi-Fi poll
 * still running after the user backed out) sees `runId !== current` and exits
 * without touching state. A `mountedRef` guards against post-unmount setState.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import {
  type BleDevice,
  type ScanController,
  StaleBondError,
  connect as bleConnect,
  disconnect as bleDisconnect,
  reachyBySignal,
  startContinuousScan,
  watchConnection,
} from '@/features/ble/bleWifi';
import {
  type CentralRobotEntry,
  extractRobotHardwareId,
  fetchRobotsFromCentral,
} from '@/features/auth/fetchRobotsFromCentral';
import {
  IDENTIFY_SOUND,
  MIN_WIFI_SETUP_VERSION,
  RobotOutdatedError,
  WAITING_MOVE,
  authenticate,
  gotoSleep,
  keyExchange,
  play,
  playSound,
  readIdentity,
  readNetworkInfo,
  toSetupError,
  wifiStatus,
  type WifiStatus,
} from './protocol';
import { SKIP_DAEMON_UPDATE } from '@/shared/env';
import { getPlatform } from '@/shared/platform';
import { openExternalUrl } from '@/shared/tauri/openUrl';
import { fetch as tauriFetch } from '@tauri-apps/plugin-http';

import { ensureDaemonRunning } from './ensureDaemonRunning';
import { createSetupLanPermissionRequest, setupLanPermissionMessage } from './setupLanPermission';
import { RobotUpdateUnconfirmedError, type RobotUpdateProgress, updateRobot } from './robotUpdate';
import type { RobotIdentity, SetupError, SetupPhase, SetupResult } from './types';
import { updateCheck, updateInfo, updateStart } from './updateProtocol';
import { WifiJoinError, joinNetwork, scanWifiResilient as scanWifiWithRetries } from './wifiJoin';

// Wi-Fi join polling lives in `wifiJoin.ts` (nmcli connect + DHCP can take a
// while; the join only counts once NETWORK_STATUS reports the LAN IP, which
// lags DHCP by up to its ~10 s refresh tick).
// Central registration after a successful Wi-Fi join: the robot has to reach
// the HF Space and register as a producer, which lags the local join.
const CENTRAL_POLL_INTERVAL_MS = 4_000;
const CENTRAL_POLL_TIMEOUT_MS = 75_000;
// The daemon's NETWORK_STATUS characteristic (cdef4) refreshes on a ~10 s tick,
// so a freshly-assigned LAN IP can lag by that much. The window has to cover
// at least two ticks: 12 s used to expire before the IP ever showed up.
const IP_POLL_INTERVAL_MS = 1_500;
const IP_POLL_TIMEOUT_MS = 30_000;
// Phone→robot HTTP probe after the IP is known (the true "same network" test).
const REACHABILITY_TIMEOUT_MS = 5_000;

// iOS WKWebView: arming CoreBluetooth in the same frame as the wizard enter
// animation leaves a white screen until the app is backgrounded. Defer the
// first scan until after two animation frames + a short settle window so
// "Find me" is painted before the system Bluetooth sheet appears.
const BLE_SCAN_BOOT_DELAY_MS = 650;

// Robot-side OAuth entry point: opening this in the system browser makes the
// robot's daemon redirect to Hugging Face, handle the callback, store its own
// token, and start the central relay. We reach the robot STRICTLY by the LAN
// IP read over BLE — mDNS (`reachy-mini.local`) is unreliable on mobile /
// WKWebView and buys nothing here (setup always happens on the phone's own
// network), so there is no hostname fallback: a missing IP is a hard error.
// The phone must be on the robot's Wi-Fi for HF to redirect back.
function robotOAuthBeginUrl(ip: string): string {
  return `http://${ip}:8000/api/hf-auth/oauth/begin`;
}

// ── Device-code OAuth (RFC 8628): redirect-free, mDNS-free HF sign-in ────────
// The robot polls Hugging Face directly, so NOTHING has to be reachable at a
// fixed hostname (`reachy-mini.local`) and there is no HF→robot callback: the
// phone just opens HF's device page and the robot fetches the token itself.
// This is the preferred path. It exists only on daemons that expose
// `/api/hf-auth/oauth/device/*` (v1.10+); on older daemons `startDeviceCode`
// returns `null` and `linkAccount` falls back to the legacy `/oauth/begin`
// redirect flow (whose callback still hits `reachy-mini.local` — the residual
// mDNS dependency we can't retrofit onto already-shipped robots). Both flows
// talk to the robot STRICTLY by the LAN IP read over BLE.
interface DeviceCodeStart {
  sessionId: string;
  userCode: string;
  /** HF page to open (`verification_uri`), used as the manual "open again" link. */
  verificationUri: string;
  /** Same page with `?user_code=…` pre-filled (`verification_uri_complete`). */
  verificationUriComplete: string;
  /** Poll cadence, floored so a tiny value can't hammer the robot. */
  intervalMs: number;
  /** How long the user has to authorize before the code expires. */
  expiresInMs: number;
}

type DeviceCodeStatus = 'pending' | 'authorized' | 'error' | 'expired' | 'cancelled';

const DEVICE_POLL_MIN_INTERVAL_MS = 2_000;
// Hard ceiling on the browser-authorize wait, even if HF advertises longer.
const DEVICE_AUTH_TIMEOUT_MS = 300_000;

function robotDeviceBase(ip: string): string {
  return `http://${ip}:8000/api/hf-auth/oauth/device`;
}

// POST the robot's device-start endpoint. Returns `null` when the route is
// absent (older daemon → caller uses the legacy begin flow). Throws on
// transport / server errors (robot unreachable, HF failed to issue a code) so
// the caller surfaces an explicit failure instead of a fake success.
async function startDeviceCode(ip: string): Promise<DeviceCodeStart | null> {
  const resp = await tauriFetch(`${robotDeviceBase(ip)}/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
  });
  // Route doesn't exist on daemons predating the device-code flow.
  if (resp.status === 404 || resp.status === 405) return null;
  if (!resp.ok) throw new Error(`device/start failed (HTTP ${resp.status})`);
  const data = (await resp.json()) as {
    status?: string;
    session_id?: string;
    user_code?: string;
    verification_uri?: string;
    verification_uri_complete?: string;
    interval?: number;
    expires_in?: number;
    message?: string;
  };
  if (data.status === 'error' || !data.session_id || !data.user_code) {
    throw new Error(data.message ?? 'The robot could not start Hugging Face sign-in.');
  }
  const verificationUri = data.verification_uri ?? 'https://huggingface.co/oauth/device';
  return {
    sessionId: data.session_id,
    userCode: data.user_code,
    verificationUri,
    verificationUriComplete: data.verification_uri_complete ?? verificationUri,
    intervalMs: Math.max((data.interval ?? 5) * 1000, DEVICE_POLL_MIN_INTERVAL_MS),
    expiresInMs: Math.min((data.expires_in ?? 900) * 1000, DEVICE_AUTH_TIMEOUT_MS),
  };
}

async function getDeviceStatus(ip: string, sessionId: string): Promise<DeviceCodeStatus> {
  const resp = await tauriFetch(`${robotDeviceBase(ip)}/status/${sessionId}`, { method: 'GET' });
  if (!resp.ok) throw new Error(`device/status failed (HTTP ${resp.status})`);
  const data = (await resp.json()) as { status?: string };
  return (data.status as DeviceCodeStatus) ?? 'pending';
}

// Best-effort probe of the daemon's own health, used to explain a failed
// central confirmation. A daemon that boots into an error state (e.g. a motor
// missing from the serial bus) never starts its media stack, so its central
// relay can never register — the robot then looks like a failed sign-in
// (`oauth-unconfirmed`) when the sign-in actually succeeded. Reading
// `/api/daemon/status` over the LAN lets us surface the REAL cause instead.
// Returns the daemon's error description, or `null` when the daemon looks
// healthy / can't be reached (the caller keeps the generic message then).
async function probeDaemonFault(ip: string): Promise<string | null> {
  try {
    const resp = await tauriFetch(`http://${ip}:8000/api/daemon/status`, {
      method: 'GET',
      signal: AbortSignal.timeout(5_000),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as { state?: string; error?: string | null };
    if (data.error) return data.error;
    if (data.state === 'error') return 'The robot software is in an error state.';
    if (data.state === 'stopped') return 'The robot software is stopped.';
    return null;
  } catch {
    return null;
  }
}

// Daemon version over HTTP at the robot's LAN IP, or null when unreachable
// (mid-restart) or not reported. This is how the pre-sign-in update confirms
// the robot came back on the new version: BLE goes quiet across that restart.
async function readDaemonVersion(ip: string): Promise<string | null> {
  try {
    const resp = await tauriFetch(`http://${ip}:8000/api/daemon/status`, {
      method: 'GET',
      signal: AbortSignal.timeout(REACHABILITY_TIMEOUT_MS),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as { version?: string | null };
    return data.version ?? null;
  } catch {
    return null;
  }
}

// Can the PHONE reach the robot's daemon at the LAN IP read over BLE? Knowing
// the robot's IP proves nothing about the phone's own network - this HTTP
// round-trip is the actual "same network" test the OAuth handoff depends on.
// Any HTTP response (even non-2xx) proves mutual reachability; only a failed
// request (different network, AP isolation, firewall) returns false.
async function probeRobotReachable(ip: string): Promise<boolean> {
  try {
    await tauriFetch(`http://${ip}:8000/api/daemon/status`, {
      method: 'GET',
      signal: AbortSignal.timeout(REACHABILITY_TIMEOUT_MS),
    });
    return true;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export interface UseSetupMachineOptions {
  /** HF token, used to poll central for the freshly-provisioned robot. */
  token: string;
}

export interface SetupMachine {
  phase: SetupPhase;
  error: SetupError | null;
  scanning: boolean;
  /** True during the post-mount settle window before the first BLE scan arms. */
  scanBooting: boolean;
  devices: BleDevice[];
  networks: string[];
  selectedSsid: string | null;
  result: SetupResult | null;
  /** LAN IP the robot got after joining Wi-Fi, discovered over BLE. `null`
   *  until known (or if it couldn't be read — account linking then errors out
   *  with `robot-ip-unknown`, since we never fall back to mDNS). */
  robotLanIp: string | null;
  /** True while a BLE NETWORK_STATUS poll is hunting for the robot's LAN IP.
   *  Lets the UI show a live "determining address…" state instead of a badge
   *  that silently stays empty. */
  resolvingIp: boolean;
  /** Phone→robot HTTP probe result once `robotLanIp` is known: `true` when the
   *  phone reached the daemon at that IP (genuinely same network), `false`
   *  when the request failed, `null` while unknown / still checking. */
  robotReachable: boolean | null;
  checkingRobotReachability: boolean;
  /** SSID the robot is CONFIRMED to be connected to (fast-path detection or a
   *  successful join), as opposed to `selectedSsid` which is merely the last
   *  network the user tapped. Lets the pick view mark the current network and
   *  offer to keep it instead of asking for a password again. */
  connectedSsid: string | null;
  /** Device-code shown to the user during `device-code-waiting` (redirect-free
   *  HF sign-in). `null` outside that phase / on the legacy begin flow. */
  deviceUserCode: string | null;
  /** HF verification URL for the device-code flow (`verification_uri_complete`,
   *  i.e. with `?user_code=` appended). Opened by the view's explicit "open
   *  browser" action - never auto-opened. `null` outside the device-code flow. */
  deviceVerificationUri: string | null;
  /** Progress of the daemon update run before sign-in (`updating-robot`).
   *  `null` until an update actually starts. */
  robotUpdate: RobotUpdateProgress | null;

  // actions
  startScanning: () => void;
  rescan: () => void;
  selectDevice: (device: BleDevice) => void;
  submitPin: (pin: string) => void;
  rescanWifi: () => void;
  selectNetwork: (ssid: string) => void;
  submitPassword: (password: string, ssid?: string) => void;
  /** Robot already on Wi-Fi: skip provisioning, jump to account linking. */
  skipWifiSetup: () => void;
  /** Answer the pre-sign-in update offer: install now, or skip it. */
  answerRobotUpdate: (install: boolean) => void;
  linkAccount: () => void;
  retry: () => void;
  reset: () => void;
  /** Rewind one logical step (see `goBack`). */
  goBack: () => void;
  /** Whether an in-flow previous step exists; when false the header's Back
   *  button should exit the wizard instead. */
  canGoBack: boolean;
}

export function useSetupMachine({ token }: UseSetupMachineOptions): SetupMachine {
  // The wizard opens on the scan step. The OS Bluetooth permission prompt is
  // raised by the scan attempt itself; the first attempt is deferred briefly
  // so iOS can finish painting the WebView (see `scheduleBleScanStart`).
  const [phase, setPhase] = useState<SetupPhase>('scanning');
  const [error, setError] = useState<SetupError | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanBooting, setScanBooting] = useState(true);
  const [devices, setDevices] = useState<BleDevice[]>([]);
  const [networks, setNetworks] = useState<string[]>([]);
  const [selectedSsid, setSelectedSsid] = useState<string | null>(null);
  const [result, setResult] = useState<SetupResult | null>(null);
  const [robotLanIp, setRobotLanIp] = useState<string | null>(null);
  const [resolvingIp, setResolvingIp] = useState(false);
  const [robotReachable, setRobotReachable] = useState<boolean | null>(null);
  const [checkingRobotReachability, setCheckingRobotReachability] = useState(false);
  const [requestSetupLanPermission] = useState(createSetupLanPermissionRequest);
  // Confirmed connection (fast path / successful join). Mirrored in a ref so
  // `goBack` - a dep-less callback - can route on it without a stale closure.
  const [connectedSsid, setConnectedSsid] = useState<string | null>(null);
  const connectedSsidRef = useRef<string | null>(null);
  const [deviceUserCode, setDeviceUserCode] = useState<string | null>(null);
  const [deviceVerificationUri, setDeviceVerificationUri] = useState<string | null>(null);
  const [robotUpdate, setRobotUpdate] = useState<RobotUpdateProgress | null>(null);
  // Resolves the pending update offer (`robotUpdate.stage === 'offer'`).
  const answerUpdateRef = useRef<((install: boolean) => void) | null>(null);

  // Values threaded through async chains (avoid stale-closure reads).
  const pinRef = useRef<string>('');
  const keyexRef = useRef<string>('');
  /** Networks saved on the robot (authed WIFI_STATUS), so a password typed for
   *  one of them re-keys it instead of being ignored by the daemon. */
  const knownSsidsRef = useRef<string[]>([]);
  const identityRef = useRef<RobotIdentity | null>(null);
  // LAN IP read over BLE after the Wi-Fi join; drives the OAuth URL. Kept in a
  // ref too so `linkAccount` reads it without a stale closure.
  const robotIpRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const runIdRef = useRef(0);
  // The live continuous-scan loop (null when not scanning). Stopped before any
  // connect (the radio can't scan + connect at once) and on unmount.
  const scanCtrlRef = useRef<ScanController | null>(null);
  // Generation counter for IP-resolve loops: only the LATEST loop may clear
  // `resolvingIp` on exit, so a stale loop dying late can't wipe the flag a
  // newer loop just set.
  const ipResolveSeqRef = useRef(0);
  const scanBootRafRef = useRef<number | null>(null);
  const scanBootTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Boot launch fired while the app was hidden; `visibilitychange` finishes it. */
  const scanBootAwaitingVisibleRef = useRef(false);
  /** Set once the native scanner has been armed at least once (refocus resume). */
  const bleScanEverStartedRef = useRef(false);
  /** True while `bleConnect` is in flight: it owns the link's failures then. */
  const linkingRef = useRef(false);
  /** Last known state of the GATT link (the update step expects it to drop). */
  const bleConnectedRef = useRef(false);

  const cancelScanBoot = useCallback(() => {
    if (scanBootRafRef.current !== null) {
      cancelAnimationFrame(scanBootRafRef.current);
      scanBootRafRef.current = null;
    }
    if (scanBootTimerRef.current) {
      clearTimeout(scanBootTimerRef.current);
      scanBootTimerRef.current = null;
    }
    scanBootAwaitingVisibleRef.current = false;
  }, []);

  const stopScanLoop = useCallback(async () => {
    const ctrl = scanCtrlRef.current;
    scanCtrlRef.current = null;
    if (ctrl) await ctrl.stop();
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelScanBoot();
      // Best-effort: stop scanning + drop the BLE link when the wizard unmounts.
      void scanCtrlRef.current?.stop();
      scanCtrlRef.current = null;
      void bleDisconnect();
    };
  }, [cancelScanBoot]);

  // Drive the BLE disconnect signal: if the link drops mid-flow (not on a
  // terminal phase), surface it as a recoverable error.
  const phaseRef = useRef<SetupPhase>(phase);
  phaseRef.current = phase;
  useEffect(() => {
    void watchConnection((connected) => {
      bleConnectedRef.current = connected;
      if (connected) return;
      // A connect that fails also reports the link as down, and the connect's
      // own error says why (a stale bond is not "move closer").
      if (linkingRef.current) return;
      const p = phaseRef.current;
      const midFlow = p !== 'scanning' && p !== 'done' && p !== 'error';
      // Once the HF sign-in is underway BLE has done its job (IP resolved, all
      // remaining traffic is HTTP + central). Opening the browser backgrounds
      // the app and iOS then drops the GATT link, so a disconnect here is
      // EXPECTED - erroring out (and bumping runId, which silently kills the
      // device-code poll loop) would fail every successful sign-in. The only
      // casualty is the final goto-sleep BLE cue, which is best-effort anyway.
      // The pre-sign-in update ends with the new daemon restarting the BLE
      // service, so a drop there is the update finishing (confirmed over HTTP).
      const bleNoLongerNeeded =
        p === 'updating-robot' || p === 'device-code-waiting' || p === 'central-waiting';
      if (midFlow && !bleNoLongerNeeded && mountedRef.current) {
        runIdRef.current += 1; // abort any in-flight chain
        setError({
          code: 'ble-dropped',
          message: 'The Bluetooth connection dropped. Move closer and try again.',
          recoverPhase: 'scanning',
        });
        setPhase('error');
      }
    });
  }, []);

  const fail = useCallback((reply: string, fallback: SetupPhase) => {
    if (!mountedRef.current) return;
    setError(toSetupError(reply, fallback));
    setPhase('error');
  }, []);

  // The robot echoed a setup command back instead of running it → its software
  // predates the BLE Wi-Fi setup (v1.8.2). The echo (read synchronously off
  // RESPONSE) is itself the definitive signal, so there's nothing more to ask:
  // `UPDATE_CHECK` shares the same v1.8.2 floor and would just echo too.
  const failOutdated = useCallback(() => {
    setError({
      code: 'robot-outdated',
      message:
        'This Reachy’s software is too old to set up Wi-Fi over Bluetooth. ' +
        `It needs ${MIN_WIFI_SETUP_VERSION} or newer. Reflash it from a computer with ` +
        'the Reachy Mini Flasher (this resets the robot to factory settings), then ' +
        'start setup again.',
      recoverPhase: 'scanning',
    });
    setPhase('error');
  }, []);

  // ── PAIR ──────────────────────────────────────────────────────────────────

  // Continuous scan: keeps the list live the whole time the scan view is up
  // (new robots appear, vanished ones drop out) instead of a single frozen
  // sweep. Restarted on refocus and explicit rescan; stopped before connect.
  const startScanning = useCallback(() => {
    const runId = (runIdRef.current += 1);
    setScanBooting(false);
    bleScanEverStartedRef.current = true;
    setError(null);
    setDevices([]);
    setScanning(true);
    setPhase('scanning');
    void stopScanLoop();
    scanCtrlRef.current = startContinuousScan({
      onUpdate: (live) => {
        if (runId === runIdRef.current && mountedRef.current) {
          // Reachy Minis only, strongest signal first.
          setDevices(reachyBySignal(live));
        }
      },
      onError: (e) => {
        if (runId !== runIdRef.current || !mountedRef.current) return;
        const msg = e.message ?? String(e);
        const permission = /permission/i.test(msg);
        setScanning(false);
        setError({
          code: permission ? 'permission-denied' : 'unknown',
          message: permission
            ? 'Bluetooth permission is needed to find your Reachy. Approve it, then scan again.'
            : msg,
          recoverPhase: 'scanning',
        });
        setPhase('error');
      },
    });
  }, [stopScanLoop]);

  const rescan = useCallback(() => startScanning(), [startScanning]);

  const scheduleBleScanStart = useCallback(
    (mode: 'deferred' | 'immediate') => {
      cancelScanBoot();

      const launch = (): void => {
        scanBootTimerRef.current = null;
        if (!mountedRef.current) return;
        if (document.visibilityState !== 'visible') {
          // Permission sheet or browser handoff can hide us; defer to the
          // next `visibilitychange` instead of skipping (skipping looked like
          // a dead app).
          scanBootAwaitingVisibleRef.current = true;
          return;
        }
        startScanning();
      };

      if (mode === 'immediate') {
        setScanBooting(false);
        launch();
        return;
      }

      setScanBooting(true);
      scanBootRafRef.current = requestAnimationFrame(() => {
        scanBootRafRef.current = requestAnimationFrame(() => {
          scanBootRafRef.current = null;
          scanBootTimerRef.current = window.setTimeout(launch, BLE_SCAN_BOOT_DELAY_MS);
        });
      });
    },
    [cancelScanBoot, startScanning],
  );

  // Auto-start the BLE scan after the wizard paints (deferred). Intentionally
  // NO mount-guard ref: under StrictMode the effect is cleaned up + re-run, and
  // a persisted guard would skip the restart and leave the view with a dead
  // (stopped) scanner. The cleanup cancels the pending boot (frames + timer),
  // so a dev double-invoke schedules a single scan; on unmount the scanner is
  // torn down by the cleanup effect above.
  useEffect(() => {
    scheduleBleScanStart('deferred');
    return cancelScanBoot;
  }, [scheduleBleScanStart, cancelScanBoot]);

  // Re-scan when the app comes back to the foreground while the scan view is
  // showing: mobile OSes kill an in-flight BLE scan when the app backgrounds,
  // so without this the list would silently stop refreshing on return. Only
  // resume after the user has already entered the scan flow once (avoid firing
  // BLE during the initial deferred window).
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      if (scanBootAwaitingVisibleRef.current) {
        scanBootAwaitingVisibleRef.current = false;
        startScanning();
        return;
      }
      if (phaseRef.current !== 'scanning') return;
      if (!bleScanEverStartedRef.current) return;
      if (scanBootRafRef.current !== null || scanBootTimerRef.current) return;
      startScanning();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [startScanning]);

  const selectDevice = useCallback(
    (device: BleDevice) => {
      const runId = (runIdRef.current += 1);
      setError(null);
      setScanning(false);
      setPhase('connecting');
      void (async () => {
        try {
          // The radio can't scan and connect simultaneously — stop the loop first.
          await stopScanLoop();
          linkingRef.current = true;
          try {
            await bleConnect(device.address, undefined, { bonded: device.bonded });
          } finally {
            linkingRef.current = false;
          }
          bleConnectedRef.current = true;
          if (runId !== runIdRef.current || !mountedRef.current) return;
          // Play the identify chirp (sound only, no motion) so the user hears
          // which physical Reachy they just tapped. Public BLE command (no
          // PIN). Kept SEQUENTIAL on the shared command/response channel (a
          // concurrent sendCommand would flush the notification backlog and
          // could collide with the PIN step); best-effort so a failed cue
          // never blocks setup.
          await playSound(IDENTIFY_SOUND);
          if (runId !== runIdRef.current || !mountedRef.current) return;
          const id = await readIdentity();
          if (runId !== runIdRef.current || !mountedRef.current) return;
          // Keep only in a ref: the hardware id is read later by `linkAccount`
          // to match the robot on central. Nothing in the UI renders it.
          identityRef.current = id;
          setPhase('pin');
        } catch (e) {
          if (runId !== runIdRef.current || !mountedRef.current) return;
          if (e instanceof StaleBondError) {
            setError({
              code: 'ble-bond-stale',
              message:
                'Your phone kept an old Bluetooth pairing with this Reachy that no longer works. ' +
                'Forget “reachy-mini” in your Bluetooth settings, then try again.',
              recoverPhase: 'scanning',
            });
            setPhase('error');
            return;
          }
          setError({
            code: 'connect-failed',
            message: 'Could not connect to this robot. Make sure it is powered on and close by.',
            recoverPhase: 'scanning',
          });
          setPhase('error');
        }
      })();
    },
    [stopScanLoop],
  );

  // The first `WIFI_SCAN` after the robot leaves hotspot mode is usually
  // empty; the shared helper retries (see `wifiJoin.ts`).
  const scanWifiResilient = useCallback(
    (runId: number): Promise<string[]> =>
      scanWifiWithRetries(() => runId !== runIdRef.current || !mountedRef.current),
    [],
  );

  // The probe upgrades the badge from 'IP found' to 'reachable'. On Android,
  // only launch it after the local-network permission gate has resolved.
  const checkRobotReachable = useCallback((ip: string) => {
    setRobotReachable(null);
    setCheckingRobotReachability(true);
    void (async () => {
      const ok = await probeRobotReachable(ip);
      // Keyed to the IP, NOT the runId: navigation actions (Continue,
      // Sign in) bump runId while this probe is in flight, and a runId
      // guard would drop a perfectly valid result - leaving the badge
      // stuck on "checking" even though the robot answered. Stale
      // sessions are covered by the IP key instead: reset() nulls
      // robotIpRef and a new resolve overwrites it.
      if (mountedRef.current && robotIpRef.current === ip) {
        setRobotReachable(ok);
        setCheckingRobotReachability(false);
      }
    })();
  }, []);

  const adoptRobotIp = useCallback((ip: string) => {
    robotIpRef.current = ip;
    setRobotLanIp(ip);
    setRobotReachable(null);
    setCheckingRobotReachability(false);
    if (getPlatform() !== 'android') checkRobotReachable(ip);
  }, [checkRobotReachable]);

  const prepareSetupLan = useCallback(async (
    runId: number,
    recoverPhase: 'wifi-already-connected' | 'linking-account',
  ): Promise<boolean> => {
    const stale = () => runId !== runIdRef.current || !mountedRef.current;
    if (stale()) return false;
    if (getPlatform() !== 'android') return true;
    const status = await requestSetupLanPermission();
    if (stale()) return false;
    const message = setupLanPermissionMessage(status);
    if (message) {
      setError({ code: 'local-network-permission', message, recoverPhase });
      setPhase('error');
      return false;
    }
    return true;
  }, [requestSetupLanPermission]);

  // Poll the BLE NETWORK_STATUS characteristic until the robot reports a LAN
  // IP (or `timeoutMs` elapses). The characteristic refreshes on a ~10 s tick
  // daemon-side, so a single read is a coin flip — every caller that needs the
  // IP goes through this loop. Publishes progress via `resolvingIp` /
  // `robotLanIp` so the UI can show a live "determining address" badge.
  // Returns the IP, or null on timeout/cancellation.
  const resolveRobotIp = useCallback(async (runId: number, timeoutMs: number): Promise<string | null> => {
    const seq = (ipResolveSeqRef.current += 1);
    setResolvingIp(true);
    setRobotReachable(null);
    setCheckingRobotReachability(false);
    try {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        try {
          const net = await readNetworkInfo();
          if (runId !== runIdRef.current || !mountedRef.current) return null;
          if (net.mode === 'connected' && net.ip) {
            adoptRobotIp(net.ip);
            return net.ip;
          }
        } catch {
          /* transient BLE read hiccup - retry until the deadline */
        }
        if (runId !== runIdRef.current || !mountedRef.current) return null;
        if (Date.now() > deadline) return null;
        await sleep(IP_POLL_INTERVAL_MS);
        if (runId !== runIdRef.current || !mountedRef.current) return null;
      }
    } finally {
      if (mountedRef.current && seq === ipResolveSeqRef.current) setResolvingIp(false);
    }
  }, [adoptRobotIp]);

  // ── UPDATE (before sign-in) ────────────────────────────────────────────────
  //
  // Bring the robot to the latest daemon, then move on to account linking.
  // Signing in on the factory daemon and updating later is what broke
  // out-of-the-box setup (legacy mDNS sign-in, login lost across the update,
  // a session-side update screen that can't see the restart): see
  // `robotUpdate.ts`. Needs the LAN IP to confirm the update, so it is
  // skipped when the IP is unknown. Any failure to CHECK never blocks setup.
  const updateThenLink = useCallback(async (runId: number): Promise<void> => {
    const stale = () => runId !== runIdRef.current || !mountedRef.current;
    const ip = robotIpRef.current;
    if (ip) {
      if (!(await prepareSetupLan(runId, 'wifi-already-connected')) || stale()) return;
      if (getPlatform() === 'android') checkRobotReachable(ip);
    }
    if (ip && !SKIP_DAEMON_UPDATE) {
      try {
        const outcome = await updateRobot({
          // The PIN session expires after 300 s; typing the Wi-Fi password
          // can take longer than that.
          reauthenticate: () => authenticate(pinRef.current),
          check: updateCheck,
          offer: (check) =>
            new Promise<boolean>((resolve) => {
              if (stale()) return resolve(false);
              answerUpdateRef.current = resolve;
              setRobotUpdate({ stage: 'offer', from: check.current, to: check.latest });
              setPhase('updating-robot');
            }),
          start: updateStart,
          info: updateInfo,
          readVersion: () => readDaemonVersion(ip),
          isBleConnected: () => bleConnectedRef.current,
          isCancelled: stale,
          onProgress: (progress) => {
            if (stale()) return;
            setRobotUpdate(progress);
            setPhase('updating-robot');
          },
          sleep,
          now: Date.now,
        });
        if (outcome === null || stale()) return;
      } catch (e) {
        if (stale()) return;
        if (e instanceof RobotUpdateUnconfirmedError) {
          setError({
            code: 'robot-update-unconfirmed',
            message:
              "Your Reachy is taking longer than usual to finish its update. Give it a " +
              'minute, then continue to sign in.',
            recoverPhase: 'linking-account',
          });
        } else {
          setError({
            code: 'robot-update-failed',
            message:
              `Your Reachy couldn't update (${(e as Error).message ?? String(e)}). ` +
              'Check that your Wi-Fi has internet access, then try again.',
            recoverPhase: 'updating-robot',
          });
        }
        setPhase('error');
        return;
      }
    }
    // Cue the "waiting" idle while the account-link step is up. Sequential:
    // nothing else holds the BLE channel now. Skipped when the update's
    // restart took the link down (the cue would only time out).
    if (bleConnectedRef.current) await play(WAITING_MOVE);
    if (stale()) return;
    setPhase('linking-account');
  }, [checkRobotReachable, prepareSetupLan]);

  const submitPin = useCallback(
    (pin: string) => {
      const runId = (runIdRef.current += 1);
      pinRef.current = pin;
      setError(null);
      setPhase('authenticating');
      void (async () => {
        try {
          const ok = await authenticate(pin);
          if (runId !== runIdRef.current || !mountedRef.current) return;
          if (!ok) {
            setError({ code: 'wrong-pin', message: 'Incorrect setup code. Check under the robot.', recoverPhase: 'pin' });
            setPhase('error');
            return;
          }
          const keyex = await keyExchange();
          if (runId !== runIdRef.current || !mountedRef.current) return;
          keyexRef.current = keyex;

          // Fast path: if the robot is ALREADY on a Wi-Fi network there's
          // nothing to provision. Reading its live status over BLE lets us
          // offer to skip straight to account linking - and it's the natural
          // path for "just re-link Hugging Face" on an already-online robot.
          // Best-effort: any hiccup falls through to the normal Wi-Fi scan.
          //
          // The mode check matters: in AP mode the daemon reports
          // `{"mode":"hotspot","connected":"Hotspot"}` - `connected` is the
          // robot's OWN access point, not a LAN. Treating that as "already
          // online" used to offer a skip that could never work (the hotspot
          // IP is never a usable OAuth target). A null mode (older daemon)
          // keeps the pre-existing trust in `connected`.
          try {
            // A single WIFI_STATUS read is not trustworthy: right after the
            // KEYEX exchange the RESPONSE channel can still hold the previous
            // command's payload, which parses to {mode:null, connected:null}
            // without throwing - indistinguishable from "not on Wi-Fi" and the
            // robot then wrongly lands on the Wi-Fi pick screen. An
            // all-null status (or a read error) is treated as indeterminate
            // and retried a couple of times; a real answer always carries a
            // mode ("wlan"/"hotspot") or a connected SSID.
            let status: WifiStatus | null = null;
            for (let attempt = 0; attempt < 3; attempt++) {
              try {
                const s = await wifiStatus();
                if (runId !== runIdRef.current || !mountedRef.current) return;
                if (s.mode !== null || s.connected !== null) {
                  status = s;
                  break;
                }
              } catch {
                /* transient BLE hiccup - retry below */
              }
              if (runId !== runIdRef.current || !mountedRef.current) return;
              await sleep(800);
              if (runId !== runIdRef.current || !mountedRef.current) return;
            }
            knownSsidsRef.current = status?.known ?? [];
            if (status && status.connected && status.mode !== 'hotspot') {
              setSelectedSsid(status.connected);
              connectedSsidRef.current = status.connected;
              setConnectedSsid(status.connected);
              // Resolve the LAN IP so the skip path can hand OAuth a literal
              // IP (same route as the post-join flow). Runs in the BACKGROUND
              // so the "already online" view shows up immediately with a live
              // "determining address" badge; nothing else touches the BLE
              // channel while that view is idle. If it never lands,
              // `linkAccount` retries once more before failing (no mDNS
              // fallback either way).
              robotIpRef.current = null;
              setRobotLanIp(null);
              setPhase('wifi-already-connected');
              void resolveRobotIp(runId, IP_POLL_TIMEOUT_MS);
              return;
            }
          } catch {
            /* status unread - fall through to the normal Wi-Fi scan */
          }

          // Not on Wi-Fi yet: chain straight into the Wi-Fi scan.
          setPhase('wifi-scanning');
          const ssids = await scanWifiResilient(runId);
          if (runId !== runIdRef.current || !mountedRef.current) return;
          setNetworks(ssids);
          setPhase('wifi-pick');
        } catch (e) {
          if (runId !== runIdRef.current || !mountedRef.current) return;
          if (e instanceof RobotOutdatedError) {
            failOutdated();
            return;
          }
          fail((e as Error).message ?? String(e), 'pin');
        }
      })();
    },
    [fail, failOutdated, scanWifiResilient, resolveRobotIp],
  );

  // ── NETWORK ────────────────────────────────────────────────────────────────

  const rescanWifi = useCallback(() => {
    const runId = (runIdRef.current += 1);
    setError(null);
    setPhase('wifi-scanning');
    void (async () => {
      try {
        const ssids = await scanWifiResilient(runId);
        if (runId !== runIdRef.current || !mountedRef.current) return;
        setNetworks(ssids);
        setPhase('wifi-pick');
      } catch (e) {
        if (runId !== runIdRef.current || !mountedRef.current) return;
        if (e instanceof RobotOutdatedError) {
          failOutdated();
          return;
        }
        fail((e as Error).message ?? String(e), 'wifi-scanning');
      }
    })();
  }, [fail, failOutdated, scanWifiResilient]);

  // Selecting a network doesn't advance to a separate password phase: the pick
  // view expands the chosen SSID inline (accordion) and owns the password entry,
  // so both live in the single `wifi-pick` step. We still record the SSID so
  // `submitPassword` (and the wrong-password recovery) has it even without an
  // explicit argument.
  const selectNetwork = useCallback((ssid: string) => {
    setSelectedSsid(ssid);
  }, []);

  const submitPassword = useCallback(
    (password: string, ssidArg?: string) => {
      const ssid = ssidArg ?? selectedSsid;
      if (!ssid) return;
      if (ssidArg && ssidArg !== selectedSsid) setSelectedSsid(ssidArg);
      const runId = (runIdRef.current += 1);
      setError(null);
      setPhase('wifi-connecting');
      void (async () => {
        try {
          robotIpRef.current = null;
          setRobotLanIp(null);
          let ip: string | null;
          try {
            ip = await joinNetwork({
              ssid,
              password,
              pin: pinRef.current,
              keyex: keyexRef.current,
              known: knownSsidsRef.current,
              isStale: () => runId !== runIdRef.current || !mountedRef.current,
              // Cue the "waiting" idle (motion + sound) while the join runs.
              // Awaited BEFORE the poll loop: the BLE command/response channel
              // is shared, so a concurrent PLAY would collide with the status
              // reads. `play` is fire-and-forget daemon-side, so this is fast.
              onAccepted: () => play(WAITING_MOVE),
            });
          } catch (e) {
            if (!(e instanceof WifiJoinError)) throw e;
            if (runId !== runIdRef.current || !mountedRef.current) return;
            setError({ code: e.code, message: e.message, recoverPhase: 'wifi-pick' });
            setPhase('error');
            return;
          }
          if (ip === null) return;
          connectedSsidRef.current = ssid;
          setConnectedSsid(ssid);
          adoptRobotIp(ip);

          // Joined Wi-Fi with a known LAN IP → bring the daemon up to date,
          // then hand off to robot-side HF OAuth, the last human step of
          // setup. (Naming now happens later, in the first wake-up wizard
          // over the live session.)
          await updateThenLink(runId);
        } catch (e) {
          if (runId !== runIdRef.current || !mountedRef.current) return;
          fail((e as Error).message ?? String(e), 'wifi-pick');
        }
      })();
    },
    [selectedSsid, fail, adoptRobotIp, updateThenLink],
  );

  // Robot is already on Wi-Fi (see the `wifi-already-connected` branch in
  // `submitPin`): skip provisioning entirely and go straight to HF account
  // linking, reusing the SSID + LAN IP already read over BLE. "Use a different
  // network" instead routes to `rescanWifi` (the normal pick flow).
  const skipWifiSetup = useCallback(() => {
    const runId = (runIdRef.current += 1);
    setError(null);
    void (async () => {
      if (!robotIpRef.current) {
        // The runId bump above kills the fast path's background IP resolve;
        // finish it under the new runId before moving on. Without an IP the
        // update can't be confirmed and is skipped, so going straight to
        // sign-in would link an outdated daemon (legacy sign-in, then the
        // in-session update gate). From the pick list, a network the user
        // only expanded must not show as the current one meanwhile.
        if (connectedSsidRef.current) setSelectedSsid(connectedSsidRef.current);
        setPhase('wifi-already-connected');
        await resolveRobotIp(runId, IP_POLL_TIMEOUT_MS);
        if (runId !== runIdRef.current || !mountedRef.current) return;
      }
      await updateThenLink(runId);
    })();
  }, [resolveRobotIp, updateThenLink]);

  // ── ACCOUNT LINK (robot-side OAuth) - the last human step ────────────────────

  // Link the robot to Hugging Face so it comes online and registers on central.
  // We reach the robot STRICTLY by the LAN IP read over BLE (no mDNS fallback);
  // a missing IP is a hard `robot-ip-unknown` failure so we never open an
  // unreachable `reachy-mini.local` URL and then pretend it worked.
  //
  // Two flows, feature-detected on the robot:
  //   - device-code (preferred, mDNS-free): the robot polls HF directly, so
  //     there is no HF→robot callback and nothing depends on `reachy-mini.local`.
  //     The phone opens HF's device page and we poll the robot for completion.
  //   - legacy `/oauth/begin` (older daemons only): the robot redirects to HF
  //     and HF calls back to `reachy-mini.local` — the residual mDNS dependency
  //     we can't retrofit onto already-shipped robots. Used only when the
  //     device-code route is absent (404).
  //
  // Either way, central appearance is the ONLY success signal (token stored →
  // relay up → registered). No match ⇒ `oauth-unconfirmed` (recoverable), never
  // a fake `done`. Right before `done` we fire the canonical goto-sleep
  // trajectory (the final BLE cue) so the first wake-up wizard, which opens on
  // "Tuck Me In", starts from a robot placed EXACTLY in its sleep pose. BLE is
  // still connected here (dropped on unmount), so we AWAIT the ack to guarantee
  // the write lands before `done`; best-effort so a failed cue never blocks.
  const linkAccount = useCallback(() => {
    const runId = (runIdRef.current += 1);
    setError(null);
    setDeviceUserCode(null);
    setDeviceVerificationUri(null);
    const hwid = identityRef.current?.hardwareId ?? null;

    // Shared tail for both flows: confirm the robot registered on central, then
    // settle to sleep and finish. A `null` match is an unconfirmed sign-in —
    // unless the daemon itself reports a fault, in which case we surface THAT
    // (a robot whose backend never started can't register on central no matter
    // how well the sign-in went, and "try signing in again" would be a lie).
    const confirmOnlineAndFinish = async (ip: string): Promise<void> => {
      await ensureDaemonRunning(ip);
      if (runId !== runIdRef.current || !mountedRef.current) return;
      const matched = await waitForCentral(token, hwid, runId, runIdRef, mountedRef);
      if (runId !== runIdRef.current || !mountedRef.current) return;
      if (!matched) {
        const fault = await probeDaemonFault(ip);
        if (runId !== runIdRef.current || !mountedRef.current) return;
        if (fault) {
          setError({
            code: 'robot-daemon-error',
            message:
              "Your Reachy can't come online because its software reported a " +
              `problem: ${fault} Fix this (a restart may help), then try again.`,
            recoverPhase: 'linking-account',
          });
          setPhase('error');
          return;
        }
        setError({
          code: 'oauth-unconfirmed',
          message:
            "We couldn't confirm your Reachy came online. Finish signing in " +
            'with Hugging Face in the browser (on the same Wi-Fi as the robot), ' +
            'then try again.',
          recoverPhase: 'linking-account',
        });
        setPhase('error');
        return;
      }
      setResult({ hardwareId: hwid, robot: matched });
      await gotoSleep();
      if (runId !== runIdRef.current || !mountedRef.current) return;
      setPhase('done');
    };

    void (async () => {
      try {
        // The OAuth URL needs the robot's literal LAN IP (read over BLE - no
        // mDNS fallback). Usually resolved by the time we get here; when the
        // earlier poll came up empty (stale NETWORK_STATUS, BLE hiccup), retry
        // it now - BLE is still connected - so "Try again" from the error
        // below actually re-reads instead of looping on a dead ref.
        const previousIp = robotIpRef.current;
        let ip = previousIp;
        if (!ip) {
          ip = await resolveRobotIp(runId, IP_POLL_TIMEOUT_MS);
          if (runId !== runIdRef.current || !mountedRef.current) return;
        }
        if (!ip) {
          setError({
            code: 'robot-ip-unknown',
            message:
              "We couldn't read your Reachy's network address over Bluetooth. " +
              'Make sure the robot is connected to Wi-Fi and keep the phone ' +
              'close to it, then try again.',
            recoverPhase: 'linking-account',
          });
          setPhase('error');
          return;
        }

        if (!(await prepareSetupLan(runId, 'linking-account')) ||
            runId !== runIdRef.current || !mountedRef.current) return;
        if (getPlatform() === 'android' && previousIp !== ip) {
          checkRobotReachable(ip);
        }

        // Prefer the redirect-free device-code flow. `null` ⇒ older daemon
        // without the route ⇒ legacy begin flow.
        let start: DeviceCodeStart | null = null;
        try {
          start = await startDeviceCode(ip);
        } catch (e) {
          // Couldn't probe the device-code route (blocked by the HTTP scope, a
          // transient blip, or an old daemon that errors instead of returning a
          // clean 404). Fall back to the legacy begin flow: it drives the robot
          // through the browser (opener), so it still works when our direct HTTP
          // probe can't reach the robot. Still IP-only — never `reachy-mini.local`.
          console.warn('[setup] device-code unavailable, using legacy begin flow:', e);
          start = null;
        }
        if (runId !== runIdRef.current || !mountedRef.current) return;

        if (start) {
          // ── device-code branch (mDNS-free) ──
          // Do NOT auto-open the browser here: jumping straight to Safari hid
          // the code before the user could read it, and HF's device page makes
          // them TYPE it (the raw /oauth/device response carries no
          // verification_uri_complete - the `?user_code=` variant is
          // synthesized client-side and the page doesn't reliably prefill).
          // Instead we land on the code screen first; the user copies the code
          // and explicitly taps "open browser" (handled by the view). Polling
          // starts immediately, so authorizing from ANY device also works.
          setDeviceUserCode(start.userCode);
          setDeviceVerificationUri(start.verificationUriComplete);
          setPhase('device-code-waiting');

          const deadline = Date.now() + start.expiresInMs;
          for (;;) {
            await sleep(start.intervalMs);
            if (runId !== runIdRef.current || !mountedRef.current) return;
            let status: DeviceCodeStatus;
            try {
              status = await getDeviceStatus(ip, start.sessionId);
            } catch {
              // Transient poll blip: keep trying until the deadline.
              if (Date.now() > deadline) status = 'expired';
              else continue;
            }
            if (runId !== runIdRef.current || !mountedRef.current) return;
            if (status === 'authorized') break;
            if (status === 'error' || status === 'expired' || status === 'cancelled') {
              setError({
                code: 'oauth-unconfirmed',
                message:
                  "We couldn't confirm your Hugging Face sign-in. Open the page again, " +
                  'enter the code shown, then try again.',
                recoverPhase: 'linking-account',
              });
              setPhase('error');
              return;
            }
            if (Date.now() > deadline) {
              setError({
                code: 'oauth-unconfirmed',
                message:
                  'Sign-in timed out. Open the Hugging Face page again and enter the ' +
                  'code to finish, then try again.',
                recoverPhase: 'linking-account',
              });
              setPhase('error');
              return;
            }
          }
          // Authorized: the status route also brings the central relay up. Fall
          // through to the shared central confirmation to get the listing.
          setPhase('central-waiting');
          await confirmOnlineAndFinish(ip);
          return;
        }

        // ── legacy branch (older daemon: mDNS callback) ──
        await openExternalUrl(robotOAuthBeginUrl(ip));
        if (runId !== runIdRef.current || !mountedRef.current) return;
        setPhase('central-waiting');
        await confirmOnlineAndFinish(ip);
      } catch (e) {
        if (runId !== runIdRef.current || !mountedRef.current) return;
        fail((e as Error).message ?? String(e), 'linking-account');
      }
    })();
  }, [token, fail, resolveRobotIp, prepareSetupLan, checkRobotReachable]);

  // ── recovery / lifecycle ────────────────────────────────────────────────────

  const retry = useCallback(() => {
    const target = error?.recoverPhase ?? 'scanning';
    setError(null);
    if (target === 'wifi-already-connected' && connectedSsidRef.current) {
      setSelectedSsid(connectedSsidRef.current);
    }
    if (target === 'scanning') {
      scheduleBleScanStart('immediate');
      return;
    }
    if (target === 'wifi-scanning') {
      // `wifi-scanning` is a transient busy state with no view of its own (its
      // BusyView just spins), so parking on it would strand the user on a dead
      // spinner. Re-run the actual scan instead - it re-sets the phase AND
      // fires `scanWifiResilient`, landing back on `wifi-pick`.
      rescanWifi();
      return;
    }
    if (target === 'updating-robot') {
      // No view to park on either: re-run the check + update itself.
      void updateThenLink((runIdRef.current += 1));
      return;
    }
    // Re-enter the relevant step; the user re-performs the action (pin,
    // password, …). Bumping runId invalidates any stale chain.
    runIdRef.current += 1;
    setPhase(target);
  }, [error, scheduleBleScanStart, rescanWifi, updateThenLink]);

  // Step back one logical stage instead of bailing out of the whole wizard.
  // Any in-flight async chain is aborted first (runId bump). Returning to the
  // device list is the only destructive hop - it drops the half-open BLE link
  // and restarts the scan; the intra-session hops keep the GATT link and just
  // re-show an earlier step (the user re-performs its action to move forward).
  const goBack = useCallback(() => {
    const p = phaseRef.current;
    // An update in flight can't be called back, and abandoning its progress
    // would leave the user guessing whether the robot is mid-install.
    if (p === 'updating-robot') return;
    runIdRef.current += 1;
    setError(null);
    switch (p) {
      case 'connecting':
      case 'pin':
        void bleDisconnect();
        scheduleBleScanStart('immediate');
        return;
      case 'authenticating':
      case 'wifi-already-connected':
      case 'wifi-scanning':
      case 'wifi-pick':
        // Still authenticated over BLE - rewind to the PIN step (re-entering it
        // re-runs key-exchange + Wi-Fi scan).
        setPhase('pin');
        return;
      case 'wifi-connecting':
        setPhase('wifi-pick');
        return;
      case 'linking-account':
        // When the robot has a CONFIRMED connection (fast-path detection or a
        // join that completed), the truthful previous step is the "already
        // online" screen - not the pick list, which the skip path never even
        // populated. Restart the IP resolve if it hadn't landed (the runId
        // bump above killed any in-flight poll).
        if (connectedSsidRef.current) {
          setSelectedSsid(connectedSsidRef.current);
          setPhase('wifi-already-connected');
          if (!robotIpRef.current) void resolveRobotIp(runIdRef.current, IP_POLL_TIMEOUT_MS);
          return;
        }
        setPhase('wifi-pick');
        return;
      case 'central-waiting':
      case 'device-code-waiting':
        setPhase('linking-account');
        return;
      default:
        // scanning / done / error: no in-flow previous step.
        return;
    }
  }, [scheduleBleScanStart, resolveRobotIp]);

  const answerRobotUpdate = useCallback((install: boolean) => {
    answerUpdateRef.current?.(install);
    answerUpdateRef.current = null;
  }, []);

  const canGoBack =
    phase !== 'scanning' && phase !== 'done' && phase !== 'error' && phase !== 'updating-robot';

  const reset = useCallback(() => {
    runIdRef.current += 1;
    void stopScanLoop();
    void bleDisconnect();
    pinRef.current = '';
    keyexRef.current = '';
    knownSsidsRef.current = [];
    identityRef.current = null;
    robotIpRef.current = null;
    setRobotLanIp(null);
    setResolvingIp(false);
    setRobotReachable(null);
    setCheckingRobotReachability(false);
    connectedSsidRef.current = null;
    setConnectedSsid(null);
    setDeviceUserCode(null);
    setDeviceVerificationUri(null);
    setRobotUpdate(null);
    setError(null);
    setScanning(false);
    setDevices([]);
    setNetworks([]);
    setSelectedSsid(null);
    setResult(null);
    setScanBooting(true);
    scheduleBleScanStart('deferred');
  }, [stopScanLoop, scheduleBleScanStart]);

  return {
    phase,
    error,
    scanning,
    scanBooting,
    devices,
    networks,
    selectedSsid,
    result,
    robotLanIp,
    resolvingIp,
    robotReachable,
    checkingRobotReachability,
    connectedSsid,
    deviceUserCode,
    deviceVerificationUri,
    robotUpdate,
    startScanning,
    rescan,
    selectDevice,
    submitPin,
    rescanWifi,
    selectNetwork,
    submitPassword,
    skipWifiSetup,
    answerRobotUpdate,
    linkAccount,
    retry,
    reset,
    goBack,
    canGoBack,
  };
}

/**
 * Poll HF central until a robot whose `meta.hardware_id` matches the BLE
 * `hardwareId` shows up, or we give up. Returns the matching entry, or `null`
 * when the robot never registered in time. A `null` is now treated by
 * `linkAccount` as an UNCONFIRMED OAuth (a recoverable error), not a success.
 *
 * When we have no hwid to match on we can't confirm at all, so we resolve
 * `null` quickly (after a short grace) rather than spinning the full timeout —
 * the caller then surfaces `oauth-unconfirmed` and the user retries. (This is
 * the honest outcome: without a hwid we have no signal that sign-in worked.)
 */
async function waitForCentral(
  token: string,
  hardwareId: string | null,
  runId: number,
  runIdRef: { current: number },
  mountedRef: { current: boolean },
): Promise<CentralRobotEntry | null> {
  if (!hardwareId) {
    // Nothing to match on - give central a short grace period, then defer to
    // the list. (Avoids hanging on the spinner for a full timeout.)
    await sleep(CENTRAL_POLL_INTERVAL_MS);
    return null;
  }
  const deadline = Date.now() + CENTRAL_POLL_TIMEOUT_MS;
  for (;;) {
    const res = await fetchRobotsFromCentral(token);
    if (runId !== runIdRef.current || !mountedRef.current) return null;
    if (res.ok) {
      const match = res.robots.find((r) => extractRobotHardwareId(r) === hardwareId);
      if (match) return match;
    }
    if (Date.now() > deadline) return null;
    await sleep(CENTRAL_POLL_INTERVAL_MS);
    if (runId !== runIdRef.current || !mountedRef.current) return null;
  }
}
