/**
 * Types for the first-time Wi-Fi setup (BLE provisioning) flow.
 *
 * The wizard is a small state machine: a brand-new Reachy Mini Wireless is
 * provisioned onto the user's Wi-Fi entirely over Bluetooth (see the daemon
 * doc `BLE_WIFI_PROVISIONING.md` and `docs/FIRST_TIME_SETUP_PLAN.md`).
 */

import type { CentralRobotEntry } from '@/features/auth/fetchRobotsFromCentral';

/**
 * Linear phases of the setup wizard. The UI maps these to a 4-step
 * progress indicator (Pair / Network / Connect / Ready) via `PHASE_FRACTION`
 * in the screen; the FSM itself tracks the finer-grained phase below.
 *
 * The OS Bluetooth permission is requested implicitly by the first scan (no
 * dedicated `permission` phase). That scan is deferred briefly after mount so
 * iOS can paint the wizard before the system sheet appears. The Wi-Fi password
 * is entered inline in the `wifi-pick` step (no separate `wifi-password` phase).
 */
export type SetupPhase =
  | 'scanning' // BLE scan for advertising robots
  | 'connecting' // GATT connect + read identity (hwid)
  | 'pin' // user enters the 5-char setup code
  | 'authenticating' // PIN_ + WIFI_KEYEX in flight
  | 'wifi-already-connected' // robot already on Wi-Fi: offer to skip provisioning
  | 'wifi-scanning' // WIFI_SCAN in flight (~10 s)
  | 'wifi-pick' // choose an SSID + enter its password inline
  | 'wifi-connecting' // sealed connect + poll WIFI_STATUS
  | 'updating-robot' // daemon update over BLE before sign-in (see robotUpdate.ts)
  | 'linking-account' // robot-side HF OAuth (open browser) so it can register
  | 'device-code-waiting' // redirect-free (device-code) HF sign-in: browser open, polling the robot
  | 'central-waiting' // joined Wi-Fi, waiting to appear on HF central (last step)
  | 'done' // success - robot reachable; naming happens in the first wake-up wizard
  | 'error'; // recoverable failure (see SetupError.recoverPhase)

/**
 * What we learn about the robot once connected over BLE. The advert carries no
 * per-robot identity (all robots advertise "ReachyMini"); the canonical
 * identity below is read post-connect from the GATT characteristics.
 */
export interface RobotIdentity {
  /** SHA-256 prefix of the audio serial, read from the HARDWARE_ID GATT char.
   *  Matches `meta.hardware_id` in the HF central listing - our bridge between
   *  the BLE world and the central world. `null` when the daemon doesn't
   *  expose it. */
  hardwareId: string | null;
}

/**
 * A recoverable error, mapped from a daemon `ERROR: …` reply or a local
 * failure (permission, BLE drop). `recoverPhase` tells the wizard which step
 * to bounce back to so the user doesn't restart the whole flow.
 */
export interface SetupError {
  code:
    | 'permission-denied'
    | 'local-network-permission'
    | 'connect-failed'
    | 'wrong-pin'
    | 'wifi-scan-failed'
    | 'robot-outdated'
    | 'wrong-password'
    | 'busy'
    | 'daemon-unreachable'
    | 'ble-dropped'
    // The phone holds a Bluetooth bond the robot no longer has keys for (the
    // user paired it from the phone's settings), so every connect is refused.
    // Dropping the bond from the app failed or isn't possible (iOS): the user
    // has to forget the robot in the phone's Bluetooth settings.
    | 'ble-bond-stale'
    // Phone-side GATT state went stale (e.g. the app was killed mid-connection
    // and iOS served a cached/partial service discovery): a characteristic we
    // need is "not available". Nothing is wrong robot-side - a fresh connect
    // re-runs discovery, so recovery routes back to the scan step.
    | 'ble-stale'
    | 'timeout'
    // No usable LAN IP for the robot was read over BLE, so we can't reach its
    // OAuth endpoint. We reach the robot strictly by IP (mDNS is unreliable on
    // mobile and never used), so a missing IP is a hard, explicit failure.
    | 'robot-ip-unknown'
    // The daemon reported the pre-sign-in update as failed. Retrying re-runs
    // the update.
    | 'robot-update-failed'
    // The update started but the robot never came back on the new version in
    // time. Recovery moves on to sign-in: the robot may well have updated.
    | 'robot-update-unconfirmed'
    // The robot never registered on HF central after the OAuth step, so we
    // could not confirm sign-in actually completed. Treated as a recoverable
    // failure instead of a silent success.
    | 'oauth-unconfirmed'
    // The robot's daemon reports a fault (e.g. a motor missing from the serial
    // bus): its backend never started, so it can NOT register on central no
    // matter how well the sign-in went. Distinguished from `oauth-unconfirmed`
    // so the user is pointed at the robot, not at their HF sign-in.
    | 'robot-daemon-error'
    | 'unknown';
  /** Human-readable, shown verbatim in the error step. */
  message: string;
  /** Where "Try again" should take the user. */
  recoverPhase: SetupPhase;
}

/** Final payload handed back to the host when provisioning succeeds. */
export interface SetupResult {
  hardwareId: string | null;
  /** The matching central listing. Always non-null on success now: we only
   *  reach `done` once the robot has actually registered on central (that's
   *  our OAuth-completed signal). Kept nullable for the type's history. */
  robot: CentralRobotEntry | null;
}
