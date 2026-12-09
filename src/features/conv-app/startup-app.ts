/**
 * The app Reachy starts by itself, with no phone, and what starts it: Reachy
 * starting up, a touch on its antennas, or both. The daemon owns the setting
 * (its "startup app", `apps.get_startup` / `apps.set_startup`); the phone
 * reads it and saves the owner's choice. Until someone chooses, a Wireless
 * robot starts the conversation app on an antenna touch.
 *
 * Daemons before 1.16 have no triggers: the antennas start the app, and the
 * phone sends none.
 */
import { rpcErrorReason, type ReachyMiniInstance } from '@/features/robot-session/sdk-types';

import { CONV_APP_NAME, createConvAppClient, type StartupTrigger } from './client';

/** The triggers the phone offers, in the order it shows them. */
export const OFFERED_TRIGGERS: readonly StartupTrigger[] = ['boot', 'antenna'];

export interface StartupSetting {
  /** `null`: nothing starts by itself. */
  name: string | null;
  /** What starts it: `['antenna']` on a daemon without triggers. */
  triggers: StartupTrigger[];
}

export interface StartupAppState {
  /** `null` until read, and for good on a daemon without the verbs. */
  setting: StartupSetting | null;
  /** The daemon takes triggers; older ones start the app on an antenna touch only. */
  choosesTriggers: boolean;
  /** A change is on its way to the robot. */
  busy: boolean;
  /** Why the last change did not land, as a sentence for the UI. */
  error: string | null;
}

export const INITIAL_STARTUP_APP_STATE: StartupAppState = {
  setting: null,
  choosesTriggers: false,
  busy: false,
  error: null,
};

/** Reads retried when the link, not the robot, failed to answer. */
export const STARTUP_READ_ATTEMPTS = 3;
export const STARTUP_READ_RETRY_MS = 1_500;

const NOT_CONNECTED = 'Reachy is not connected. Wait for it to come back, then retry.';

function describeError(err: unknown, name: string | null): string {
  switch (rpcErrorReason(err)) {
    case 'not_installed':
      return name === CONV_APP_NAME
        ? 'The conversation app is not installed on Reachy yet. Start a conversation from the phone once, then retry.'
        : 'This app is no longer installed on Reachy.';
    case undefined:
      return "Reachy didn't answer. Check it is still connected, then retry.";
    default:
      return err instanceof Error && err.message ? err.message : 'Reachy refused the change.';
  }
}

/** "when Reachy starts and when its antennas are touched", for a sentence. */
export function describeTriggers(triggers: readonly StartupTrigger[]): string {
  const parts = OFFERED_TRIGGERS.filter(t => triggers.includes(t)).map(t =>
    t === 'boot' ? 'when Reachy starts' : 'when its antennas are touched'
  );
  return parts.length > 0 ? parts.join(' and ') : 'on its wake word';
}

export interface StartupAppController {
  /** Reads the setting off the robot: when the link comes up, and before a change. */
  refresh(): Promise<void>;
  /** Saves `name` (`null`: nothing) with `triggers`; resolves whether it landed. */
  save(name: string | null, triggers: StartupTrigger[]): Promise<boolean>;
  /** Stops every pending read and write from reporting. */
  dispose(): void;
}

export function createStartupAppController(
  getRobot: () => ReachyMiniInstance | null,
  onChange: (state: StartupAppState) => void,
  retryDelayMs: number = STARTUP_READ_RETRY_MS
): StartupAppController {
  let state = INITIAL_STARTUP_APP_STATE;
  let disposed = false;
  // Bumped by every write, so a read that was in flight cannot overwrite it.
  let writes = 0;

  const set = (patch: Partial<StartupAppState>) => {
    if (disposed) return;
    state = { ...state, ...patch };
    onChange(state);
  };

  return {
    async refresh() {
      for (let attempt = 1; attempt <= STARTUP_READ_ATTEMPTS && !disposed; attempt++) {
        const robot = getRobot();
        const writesBefore = writes;
        try {
          if (!robot) throw new Error('no robot');
          const { name, triggers } = await createConvAppClient(robot).getStartupApp();
          if (writes !== writesBefore) return;
          set({
            setting: { name, triggers: triggers ?? ['antenna'] },
            choosesTriggers: triggers !== undefined,
          });
          return;
        } catch (err) {
          // A reason means the robot answered: it has no such verb. Without
          // one the link dropped or timed out, which is worth another try.
          if (rpcErrorReason(err) !== undefined) {
            console.debug('[startup-app] apps.get_startup:', err);
            return;
          }
          if (attempt === STARTUP_READ_ATTEMPTS) {
            console.warn('[startup-app] apps.get_startup unreachable:', err);
            return;
          }
          await new Promise(resolve => setTimeout(resolve, retryDelayMs));
        }
      }
    },

    async save(name, triggers) {
      if (state.setting === null || state.busy) return false;
      const robot = getRobot();
      if (!robot) {
        set({ error: NOT_CONNECTED });
        return false;
      }
      const sent = state.choosesTriggers ? triggers : undefined;
      writes++;
      set({ busy: true, error: null });
      try {
        await createConvAppClient(robot).setStartupApp(name, name === null ? undefined : sent);
        set({
          setting: { name, triggers: name !== null && sent ? sent : ['antenna'] },
          busy: false,
        });
        return true;
      } catch (err) {
        console.warn('[startup-app] apps.set_startup failed:', err);
        set({ busy: false, error: describeError(err, name) });
        return false;
      }
    },

    dispose() {
      disposed = true;
    },
  };
}
