/**
 * Link the accessory on the reader to a personality: the badge's "Link
 * personality" button.
 *
 * While a conversation runs, the conversation app does it (`rfid.link_tag`),
 * as on desktop, so it also plays its write cue and knows the tag is fresh.
 * Otherwise the app is not running, and the phone writes the same token
 * through the daemon itself.
 */
import { createConvAppClient } from '@/features/conv-app/client';
import type { ReachyMiniInstance } from '@/features/robot-session/sdk-types';

import { toTagToken } from './accessory';
import { createNfcClient } from './client';
import { describeTagError, type NfcTag } from './nfcState';

export type LinkOutcome = { ok: true; written: boolean } | { ok: false; error: string };

export async function linkAccessory(
  robot: ReachyMiniInstance | null,
  personality: string,
  tag: NfcTag | null,
  { conversationLive }: { conversationLive: boolean }
): Promise<LinkOutcome> {
  const token = toTagToken(personality);
  if (!token) return { ok: false, error: 'This personality cannot be written to an accessory.' };
  if (!robot) return { ok: false, error: describeTagError('LINK_LOST') };

  if (conversationLive) {
    try {
      return { ok: true, ...(await createConvAppClient(robot).linkAccessory(personality)) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  if (tag?.content === token) return { ok: true, written: false };
  const result = await createNfcClient(robot).write({ text: token });
  return result.success
    ? { ok: true, written: true }
    : { ok: false, error: describeTagError(result.error) };
}

/**
 * Make the accessory blank again: the badge's "Unlink personality".
 *
 * A quick erase through the daemon, conversation or not: the app's own
 * `rfid.erase` only wraps it, and a running app sees the tag go blank on
 * its next read like any other change.
 */
export async function unlinkAccessory(robot: ReachyMiniInstance | null): Promise<LinkOutcome> {
  if (!robot) return { ok: false, error: describeTagError('LINK_LOST') };
  const result = await createNfcClient(robot).erase(false);
  return result.success
    ? { ok: true, written: true }
    : { ok: false, error: describeTagError(result.error) };
}
