import { SessionTransportEndedBeforeIce, SessionTransportTimeout } from './start-session';

export type LocalNetworkPermissionStatus = 'notRequired' | 'granted' | 'denied' | 'settingsRequired';

export function getLocalNetworkHelp(status: LocalNetworkPermissionStatus): {
  message: string;
  canPrompt: boolean;
} {
  if (status === 'settingsRequired') {
    return {
      message:
        'To connect directly to your Reachy over Wi-Fi, allow Nearby devices in Settings › Apps › Reachy Mini › Permissions, then try again.',
      canPrompt: false,
    };
  }
  return {
    message: 'If your Reachy is on the same Wi-Fi, allow Nearby devices to connect directly.',
    canPrompt: true,
  };
}

// Classify the raw failure before the engine replaces it with user-facing copy.
// A failed pre-ICE attempt may be related to a denied grant, but does not prove it.
export function isLocalNetworkFailureCandidate(error: unknown): boolean {
  return (
    error instanceof SessionTransportTimeout ||
    error instanceof SessionTransportEndedBeforeIce ||
    (error instanceof Error && error.message.includes('LOCAL_NETWORK_PERMISSION_MISSING'))
  );
}

export function shouldSuggestLocalNetwork(
  localNetworkDenied: boolean,
  hasReachedReady: boolean,
  localNetworkFailureCandidate: boolean,
): boolean {
  return localNetworkDenied && !hasReachedReady && localNetworkFailureCandidate;
}
