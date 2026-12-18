import { invoke } from '@tauri-apps/api/core';
import type { LocalNetworkPermissionStatus } from '@/features/robot-session/local-network-recovery';

type SetupLanStatus = LocalNetworkPermissionStatus | 'unavailable';

/** Share a pending Android prompt, but recheck on every later attempt. */
export function createSetupLanPermissionRequest(): () => Promise<SetupLanStatus> {
  let pending: Promise<SetupLanStatus> | null = null;
  return () => {
    pending ??= invoke<{ status: LocalNetworkPermissionStatus }>('prepare_local_connection')
      .then(({ status }) => status)
      .catch(() => 'unavailable' as const)
      .finally(() => { pending = null; });
    return pending;
  };
}

export function setupLanPermissionMessage(status: SetupLanStatus): string | null {
  switch (status) {
    case 'granted':
    case 'notRequired':
      return null;
    case 'denied':
      return 'To finish setup over Wi-Fi, tap Try again, then Continue or Sign in and allow Nearby devices.';
    case 'settingsRequired':
      return 'To finish setup over Wi-Fi, allow Nearby devices in Settings › Apps › Reachy Mini › Permissions, then tap Try again.';
    default:
      return 'Could not check Nearby devices access. Tap Try again to return to setup.';
  }
}
