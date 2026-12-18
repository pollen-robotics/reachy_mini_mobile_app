/**
 * React binding for the app Reachy starts by itself (`./startup-app`): reads
 * the setting each time the link to the robot comes up, and hides it while
 * the link is down so nothing shows a value it cannot change.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import type { ReachyMiniInstance } from '@/features/robot-session/sdk-types';

import type { StartupTrigger } from './client';
import {
  createStartupAppController,
  INITIAL_STARTUP_APP_STATE,
  type StartupAppController,
  type StartupAppState,
} from './startup-app';

export interface StartupAppHandle extends StartupAppState {
  refresh(): void;
  save(name: string | null, triggers: StartupTrigger[]): Promise<boolean>;
}

export function useStartupApp(
  getRobot: () => ReachyMiniInstance | null,
  live: boolean
): StartupAppHandle {
  const [state, setState] = useState(INITIAL_STARTUP_APP_STATE);
  const controllerRef = useRef<StartupAppController | null>(null);

  useEffect(() => {
    if (!live) return;
    const controller = createStartupAppController(getRobot, setState);
    controllerRef.current = controller;
    void controller.refresh();
    return () => {
      controller.dispose();
      controllerRef.current = null;
      setState(INITIAL_STARTUP_APP_STATE);
    };
  }, [getRobot, live]);

  const refresh = useCallback(() => {
    void controllerRef.current?.refresh();
  }, []);
  const save = useCallback(
    (name: string | null, triggers: StartupTrigger[]) =>
      controllerRef.current?.save(name, triggers) ?? Promise.resolve(false),
    []
  );

  return { ...state, refresh, save };
}
