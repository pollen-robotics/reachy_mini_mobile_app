/**
 * AccessoryBadge - what is on the NFC reader, as a hat button above the orb.
 *
 * A round button on the same ring as the mic and stop buttons (they sit left
 * and right of the orb, this one on top). Its look carries the state; putting
 * a tag on or taking it off shows a short toast under the orb (see
 * `accessoryChangeText`). Tapping it opens a small menu:
 *
 *        ACCESSORY
 *        Unrecognized
 *        [ Link personality ]
 *        NFC settings
 *
 * Shown only with a reader plugged in (the panel hides it otherwise).
 * Icon states:
 *   - none        : neutral (reader empty)
 *   - on reader   : orange outline and hat, like the mic button; dashed
 *                   for a blank accessory (waiting for a personality). The
 *                   menu tells linked, unrecognized and another personality apart.
 *
 * "Link personality" writes the running personality onto a blank or
 * unrecognized accessory ("Relink" when it carries another one). "Unlink
 * personality" erases an accessory carrying one, so it is blank again.
 */
import { useEffect, useRef, useState } from 'react';
import { Box, ButtonBase, Popover, Stack, Typography, alpha, useTheme } from '@mui/material';

import {
  canLinkAccessory,
  type AccessoryBadgeView,
  type AccessoryState,
  type LinkOutcome,
} from '@/features/nfc';
import { FONT_WEIGHT, RADIUS, TYPO } from '@/ui/design/tokens';

const LABEL_BY_STATE: Record<AccessoryState, string> = {
  unavailable: 'Unavailable',
  none: 'None',
  blank: 'Blank',
  known: 'Linked',
  unknown: 'Unrecognized',
};

/** Same size as the mic and stop buttons, so the three sit on one ring. */
const DISC = 52;
/** How long the outcome of a link stays in the menu. */
const MESSAGE_MS = 4_000;

/** The conversation app's web badge hat. */
export function HatIcon({ size }: { size: number }) {
  return (
    <Box
      component="svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      sx={{ width: size, height: size, flex: 'none' }}
    >
      <path d="M7 14.5V5.5A1.5 1.5 0 0 1 8.5 4h7A1.5 1.5 0 0 1 17 5.5v9" />
      <path d="M7 11.5h10" />
      <path d="M7 14.5C4.3 14.9 2.5 15.6 2.5 16.5c0 1.4 4.3 2.5 9.5 2.5s9.5-1.1 9.5-2.5c0-.9-1.8-1.6-4.5-2" />
      <path d="M7 14.5c1.4.4 3.1.6 5 .6s3.6-.2 5-.6" />
    </Box>
  );
}

interface AccessoryBadgeProps {
  /** False while hidden (no reader, other tab): closes the menu, which lives
   *  in a portal and would otherwise stay on screen. */
  visible: boolean;
  accessory: AccessoryBadgeView;
  /** The personality running, as the robot names it. */
  activePersonality: string;
  /** Its display name, for the link messages. */
  activePersonalityName: string;
  /** False while the robot does not have the running personality yet (it
   *  goes over at the next conversation start): a tag naming it would read as
   *  unrecognized there until then. */
  canLink: boolean;
  onOpen: () => void;
  onLink: () => Promise<LinkOutcome>;
  onUnlink: () => Promise<LinkOutcome>;
}

export function AccessoryBadge({
  visible,
  accessory,
  activePersonality,
  activePersonalityName,
  canLink,
  onOpen,
  onLink,
  onUnlink,
}: AccessoryBadgeProps) {
  const theme = useTheme();
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState<'link' | 'unlink' | null>(null);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  if (!visible && menuOpen) setMenuOpen(false);

  useEffect(() => {
    if (!message) return;
    const timer = window.setTimeout(() => setMessage(null), MESSAGE_MS);
    return () => window.clearTimeout(timer);
  }, [message]);

  const { state } = accessory;
  // "Linked" would only repeat the personality band; the name earns its
  // place when the accessory carries another personality than the one running.
  const mismatch = state === 'known' && accessory.personality !== activePersonality;
  const label = mismatch
    ? (accessory.personalityName ?? LABEL_BY_STATE.known)
    : LABEL_BY_STATE[state];
  const onReader = state === 'blank' || state === 'known' || state === 'unknown';
  const linking = busy === 'link';
  const showLink = linking || canLinkAccessory(accessory, activePersonality);
  // Only an accessory carrying a personality has one to unlink.
  const showUnlink = busy === 'unlink' || state === 'known';
  const accent = theme.palette.primary.main;

  const link = async (): Promise<void> => {
    setBusy('link');
    setMessage({ text: `Linking the accessory to "${activePersonalityName}"…`, error: false });
    const outcome = await onLink();
    setBusy(null);
    setMessage(
      outcome.ok
        ? {
            text: outcome.written
              ? `Accessory linked to "${activePersonalityName}".`
              : `This accessory already carries "${activePersonalityName}".`,
            error: false,
          }
        : { text: `Could not link the accessory: ${outcome.error}`, error: true }
    );
  };

  const unlink = async (): Promise<void> => {
    setBusy('unlink');
    setMessage({ text: 'Unlinking the accessory…', error: false });
    const outcome = await onUnlink();
    setBusy(null);
    setMessage(
      outcome.ok
        ? { text: 'Accessory unlinked: it is blank again.', error: false }
        : { text: `Could not unlink the accessory: ${outcome.error}`, error: true }
    );
  };

  return (
    <>
      <ButtonBase
        ref={anchorRef}
        onClick={() => setMenuOpen(true)}
        aria-label={`Accessory: ${label}`}
        aria-haspopup="dialog"
        sx={{
          width: DISC,
          height: DISC,
          borderRadius: '50%',
          // Like the mic button: white, orange outline and icon when on.
          color: onReader ? 'primary.main' : 'text.secondary',
          bgcolor: 'background.paper',
          border:
            state === 'blank'
              ? `2px dashed ${accent}`
              : `1px solid ${onReader ? accent : theme.palette.divider}`,
          WebkitTapHighlightColor: 'transparent',
        }}
      >
        <HatIcon size={24} />
      </ButtonBase>

      <Popover
        open={menuOpen}
        anchorEl={anchorRef.current}
        onClose={() => setMenuOpen(false)}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
        transformOrigin={{ vertical: 'top', horizontal: 'center' }}
        slotProps={{
          paper: { sx: { mt: 1, p: 2, maxWidth: 260, borderRadius: `${RADIUS.lg}px` } },
        }}
      >
        <Stack spacing={1.25} sx={{ alignItems: 'center', textAlign: 'center' }}>
          <Stack sx={{ alignItems: 'center', gap: 0.25, maxWidth: '100%' }}>
            {/* Same eyebrow as the personality band's "Personality". */}
            <Typography
              component="span"
              sx={{
                fontSize: TYPO.micro,
                fontWeight: FONT_WEIGHT.medium,
                color: 'text.secondary',
                opacity: 0.7,
                textTransform: 'uppercase',
                letterSpacing: '0.8px',
                lineHeight: 1.1,
              }}
            >
              Accessory
            </Typography>
            <Typography
              component="span"
              sx={{
                maxWidth: '100%',
                fontSize: 16,
                fontWeight: FONT_WEIGHT.semibold,
                lineHeight: 1.2,
                color: 'text.primary',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {label}
            </Typography>
          </Stack>

          {showLink && (
            <Box
              component="button"
              type="button"
              onClick={() => void link()}
              disabled={busy !== null || !canLink}
              sx={{
                appearance: 'none',
                font: 'inherit',
                maxWidth: '100%',
                minHeight: 34,
                px: 1.75,
                py: 0.75,
                borderRadius: `${RADIUS.sm}px`,
                border: `1px solid ${alpha(accent, 0.42)}`,
                bgcolor: alpha(accent, 0.16),
                color: 'primary.main',
                fontSize: TYPO.sm,
                fontWeight: FONT_WEIGHT.bold,
                lineHeight: 1.2,
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                cursor: linking ? 'wait' : canLink ? 'pointer' : 'default',
                opacity: linking || !canLink ? 0.65 : 1,
                transition: 'background-color 0.15s ease, opacity 0.15s ease',
                WebkitTapHighlightColor: 'transparent',
                '&:active': { bgcolor: alpha(accent, 0.24) },
              }}
            >
              {mismatch ? 'Relink personality' : 'Link personality'}
            </Box>
          )}

          {showLink && !canLink && !linking && (
            <Typography sx={{ fontSize: TYPO.xs, lineHeight: 1.35, color: 'text.secondary' }}>
              Start a conversation once so Reachy gets "{activePersonalityName}", then link it.
            </Typography>
          )}

          {showUnlink && (
            <Box
              component="button"
              type="button"
              onClick={() => void unlink()}
              disabled={busy !== null}
              sx={{
                appearance: 'none',
                font: 'inherit',
                maxWidth: '100%',
                minHeight: 34,
                px: 1.75,
                py: 0.75,
                borderRadius: `${RADIUS.sm}px`,
                border: `1px solid ${theme.palette.divider}`,
                bgcolor: 'transparent',
                color: 'text.primary',
                fontSize: TYPO.sm,
                fontWeight: FONT_WEIGHT.bold,
                lineHeight: 1.2,
                whiteSpace: 'nowrap',
                cursor: busy === 'unlink' ? 'wait' : busy ? 'default' : 'pointer',
                opacity: busy ? 0.65 : 1,
                WebkitTapHighlightColor: 'transparent',
                '&:active': { bgcolor: 'action.hover' },
              }}
            >
              Unlink personality
            </Box>
          )}

          {message && (
            <Typography
              role="status"
              sx={{
                fontSize: TYPO.xs,
                lineHeight: 1.35,
                color: message.error ? 'error.main' : 'text.secondary',
              }}
            >
              {message.text}
            </Typography>
          )}

          <ButtonBase
            onClick={() => {
              setMenuOpen(false);
              onOpen();
            }}
            sx={{
              px: 1,
              py: 0.5,
              borderRadius: `${RADIUS.sm}px`,
              fontSize: TYPO.sm,
              fontWeight: FONT_WEIGHT.medium,
              color: 'text.secondary',
              WebkitTapHighlightColor: 'transparent',
            }}
          >
            NFC settings
          </ButtonBase>
        </Stack>
      </Popover>
    </>
  );
}
