/**
 * Conversation panel.
 *
 * Pure consumer of a `RobotSessionHandle`: this panel renders the
 * orb + caption + side buttons + tool-call toast, but **does not own
 * the engine lifecycle**. The engine is mounted and torn down by the
 * `useRobotSession` hook upstream (in `RobotSessionScreen`).
 *
 * Why this split exists
 * ─────────────────────
 * In the previous architecture, the panel owned `mountConversation`
 * directly via `chainLifecycle`. That coupled the engine teardown to
 * the panel's React lifecycle, which meant any unmount of the panel
 * (e.g. tab switch, conditional rendering) implicitly tore down the
 * WebRTC session AND the robot's physical state (gotoSleep, motors
 * disabled). The new screen has multiple consumers of the same robot
 * (the conversation orb + the embedded apps iframe) that should NOT
 * trigger a robot sleep when one of them goes away. Hoisting the
 * engine to a session hook breaks that coupling cleanly.
 *
 * Responsibilities (D layer)
 * ──────────────────────────
 *   - Render the orb chrome + caption + side buttons + toast based
 *     on `session.connectionState` + `session.conversationState`.
 *   - Wire user gestures (tap orb, mute, stop) to the session
 *     methods (`triggerOrbAction`, `setMicMuted`, `requestStop`).
 *
 * Not responsibilities (A + B + C layers - moved to `useRobotSession`)
 * ──────────────────────────────────────────────────────────────────
 *   - Mount / unmount `mountConversation`.
 *   - Decide when to start / stop the WebRTC session.
 *   - Decide when to put the robot to sleep.
 *
 * The audio level CSS-vars target (the orb root element) is owned by
 * THIS panel via a ref forwarded back to the session through
 * `audioLevelsTargetRef` on the host side.
 */
import { Box, Stack } from '@mui/material';
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

import { ConversationOrb, type OrbState } from './orb/ConversationOrb';
import { ConversationCaption } from './orb/ConversationCaption';
import { MuteSideButton, StopSideButton } from './orb/ConversationSideButtons';
import { ConversationToolToast } from './orb/ConversationToolToast';
import { AccessoryBadge, HatIcon } from './AccessoryBadge';
import type {
  ConnectionState,
  ConversationState,
} from '@/features/conversation/engine/conversation-engine';
import type { RobotSessionHandle } from '@/features/robot-session/useRobotSession';
import {
  type Personality,
  useActivePersonality,
  toRobotPersonalityName,
  useIsPersonalityOnRobot,
} from '@/features/personalities';
import { accessoryChangeText, type AccessoryBadgeView, type LinkOutcome } from '@/features/nfc';
import { useActiveLanguageId } from '@/features/conversation-language';
import {
  PersonalityStore,
  PersonalityPill,
  CreatePersonalityModal,
} from '@/ui/widgets/personality-pill';

/** How long "Accessory: …" / "Accessory removed" stays under the orb. */
const ACCESSORY_TOAST_MS = 3_000;

export interface ConversationPanelProps {
  /**
   * Session handle from `useRobotSession`. The panel reads
   * `connectionState`, `conversationState`, `errorMessage`, `micMuted`,
   * `toolToastLabel` from here and forwards user gestures to the
   * session methods.
   */
  session: RobotSessionHandle;
  /**
   * Ref to attach to the orb's clickable root. The session hook
   * uses this same ref as `audioLevelsTarget` for the engine's
   * level monitors, so the orb's CSS variables animate in sync
   * with the audio. Lifted to the host so it can be wired to both
   * sides without a circular dependency.
   */
  orbRef: RefObject<HTMLButtonElement | null>;
  /**
   * Whether the conversation tab is the one currently shown. The panel
   * is kept mounted (just `display: none`d) when the user switches to
   * another tab so the WebRTC session / orb audio refs survive, so it
   * needs this signal to collapse its transient overlays (settings,
   * personality picker, authoring form) when the user leaves - they
   * shouldn't still be open when the user comes back to a clean orb.
   * Defaults to `true` for standalone callers.
   */
  active?: boolean;
  /**
   * Fired when the persona authoring form opens / closes (create AND edit).
   * The shell hides its bottom tab bar while it's up: switching tabs runs the
   * `active` teardown below, which drops the form and every unsaved field with
   * it, so leaving a 50%-width "throw my draft away" target sitting under the
   * CTA is a trap. Always fired with `false` on unmount.
   */
  onAuthoringChange?: (authoring: boolean) => void;
  /** What is on the NFC reader, shown in the orb area like the
   *  conversation app's own "Accessory" badge. Omitted: no badge. */
  accessory?: AccessoryBadgeView;
  /** Tapping the accessory badge: the host opens Settings on NFC. */
  onOpenAccessory?: () => void;
  /** "Link personality": write `personality` (as the robot names it) onto the accessory. */
  onLinkAccessory?: (personality: string) => Promise<LinkOutcome>;
  /** "Unlink personality": make the accessory blank again. */
  onUnlinkAccessory?: () => Promise<LinkOutcome>;
}

/** Which persona-authoring form (if any) is open in the body slot. */
type PersonaFormMode =
  | { kind: 'create' }
  | { kind: 'edit'; persona: Personality }
  | null;

export function ConversationPanel({
  session,
  orbRef,
  active = true,
  onAuthoringChange,
  accessory,
  onOpenAccessory,
  onLinkAccessory,
  onUnlinkAccessory,
}: ConversationPanelProps) {
  const orbState = mapToOrb(session.connectionState, session.conversationState);
  const live =
    session.conversationState === 'listening' ||
    session.conversationState === 'user-speaking' ||
    session.conversationState === 'processing' ||
    session.conversationState === 'ai-speaking';

  // "Engaged" = the user has opted into the AI conversation by tapping
  // the orb, regardless of whether the backend has answered yet.
  // Tapping the orb flips the conversation FSM to `starting` (handshake)
  // BEFORE it reaches `listening`, so `live` alone would leave the
  // personality picker open through that gap - we treat that
  // `starting` as engaged too. The connection bring-up's own `starting`
  // lives on a SEPARATE FSM now, so the picker stays open while
  // the orb says "Tap to start conversation".
  const conversationEngaged =
    live || session.conversationState === 'starting';

  // The active personality, for the accessory badge's "Link personality".
  const activePersona = useActivePersonality();
  const activePersonalityId = activePersona.id;
  const activeOnRobot = useIsPersonalityOnRobot(activePersonalityId);

  // The hat shows only with a reader plugged in, and grows out of the orb
  // each time the tab opens. The tab is `display: none` while away, so the
  // reveal waits two frames for the panel to lay out, or nothing animates.
  const hatWanted = active && !!accessory && accessory.state !== 'unavailable';
  const [hatShown, setHatShown] = useState(false);
  useEffect(() => {
    if (!hatWanted) {
      setHatShown(false);
      return;
    }
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => setHatShown(true));
    });
    return () => cancelAnimationFrame(frame);
  }, [hatWanted]);

  // A short toast under the orb when an accessory goes on or off the reader.
  const [accessoryToast, setAccessoryToast] = useState<string | null>(null);
  const lastAccessoryRef = useRef(accessory);
  const accessoryToastTimerRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    const prev = lastAccessoryRef.current;
    lastAccessoryRef.current = accessory;
    const text = prev && accessory ? accessoryChangeText(prev, accessory) : null;
    if (!text) return;
    setAccessoryToast(text);
    // Not cleared by the next render: only a newer toast restarts it.
    window.clearTimeout(accessoryToastTimerRef.current);
    accessoryToastTimerRef.current = window.setTimeout(
      () => setAccessoryToast(null),
      ACCESSORY_TOAST_MS
    );
  }, [accessory]);
  useEffect(() => () => window.clearTimeout(accessoryToastTimerRef.current), []);

  // Personality picker open / closed. When open, the body slot
  // below the sub-header swaps from the orb area to the persona
  // picker (see PersonalityStore). The hero band's chevron
  // mirrors this state via its `open` prop.
  //
  // We deliberately auto-close the picker when a conversation
  // becomes live: a backend session firing while the user is still
  // browsing the picker would feel like the app skipped a beat. Only
  // on that edge: the user can reopen it while Reachy talks.
  // Same idea on engine errors - the user needs to see the orb's
  // error state, not a stale picker.
  // Defaults to closed so the orb is the landing surface when the
  // panel opens (e.g. right after connecting to a robot); the user
  // opens the picker explicitly via the hero band's chevron.
  const [pickerOpen, setPickerOpen] = useState(false);

  useEffect(() => {
    if (conversationEngaged || session.connectionState === 'error') {
      setPickerOpen(false);
    }
  }, [conversationEngaged, session.connectionState]);

  // Picking a persona in the store closes the picker, but on a SHORT
  // delay: closing instantly would cut off the tile's selection pop +
  // check-badge animation, making the pick feel unconfirmed. The timer
  // lives in a ref so a manual toggle / an edit-form open can cancel a
  // pending close (e.g. user picks a persona then immediately taps
  // another tile's pencil - the picker must NOT vanish under the form,
  // or closing that form would strand the user on the orb).
  const pickerCloseTimerRef = useRef<number | null>(null);
  const cancelPickerClose = useCallback(() => {
    if (pickerCloseTimerRef.current !== null) {
      window.clearTimeout(pickerCloseTimerRef.current);
      pickerCloseTimerRef.current = null;
    }
  }, []);
  const handlePicked = useCallback(() => {
    cancelPickerClose();
    pickerCloseTimerRef.current = window.setTimeout(() => {
      pickerCloseTimerRef.current = null;
      setPickerOpen(false);
    }, 400);
  }, [cancelPickerClose]);
  useEffect(() => cancelPickerClose, [cancelPickerClose]);

  const togglePicker = useCallback(() => {
    cancelPickerClose();
    setPickerOpen(prev => !prev);
  }, [cancelPickerClose]);

  // "Yours" rail curate mode, HOISTED out of PersonalityStore: opening
  // a persona's editor swaps the store out of the body slot (the form
  // takes it), so store-local state would reset and closing the form
  // would land the user back in browse mode mid-curation. Living here,
  // the flag survives that round-trip; it resets whenever the picker
  // itself closes (pick, toggle, conversation start, tab switch).
  const [storeEditMode, setStoreEditMode] = useState(false);
  useEffect(() => {
    if (!pickerOpen) setStoreEditMode(false);
  }, [pickerOpen]);

  // Persona authoring form: create a new persona OR edit an existing
  // custom one. Both render EMBEDDED in the body slot (below the
  // always-visible band) rather than as a full-screen overlay, so the
  // band stays put and carries the "✕" that closes the form. Create is
  // triggered from the store's CTA card / "+ New", edit from a custom
  // tile's pencil badge in the store.
  //   - create success ("Save & use") -> close form AND picker: the
  //     band already shows the new persona (with its cooking cue), so
  //     the user lands back on the orb ready to talk.
  //   - edit success -> same, the edited persona is now active.
  //   - delete -> close form only, back to the picker where the card
  //     is now gone.
  const [formMode, setFormMode] = useState<PersonaFormMode>(null);
  const formOpen = formMode !== null;
  // True while the create form is on one of its full-panel screens (the vibe
  // hero, then generation + reveal): the band is hidden so the form fills the
  // panel area. The app's top bar stays put either way.
  const [immersiveForm, setImmersiveForm] = useState(false);
  // Band trailing affordance: closes any open form, else opens create.
  const toggleForm = useCallback(() => {
    setFormMode(prev => (prev ? null : { kind: 'create' }));
  }, []);
  const openEdit = useCallback((persona: Personality) => {
    // A pending "close after pick" must not fire under the form: the
    // picker has to still be there when the form closes back to it.
    cancelPickerClose();
    setFormMode({ kind: 'edit', persona });
  }, [cancelPickerClose]);
  const closeForm = useCallback(() => setFormMode(null), []);

  // Let the shell know an authoring form is up so it can pull its bottom tab
  // bar (see `onAuthoringChange`). The unmount cleanup matters: the panel is
  // dropped outright when the session tears down / errors out, and a stranded
  // `true` would leave the user on a tab-less screen.
  useEffect(() => {
    onAuthoringChange?.(formOpen);
  }, [formOpen, onAuthoringChange]);
  useEffect(() => () => onAuthoringChange?.(false), [onAuthoringChange]);

  // Leaving the conversation tab (the panel is kept mounted, just
  // `display: none`d) should collapse every transient overlay so the
  // user returns to a clean orb rather than a stale settings sheet /
  // personality picker / authoring form left open from last time.
  useEffect(() => {
    if (active) return;
    setPickerOpen(false);
    setFormMode(null);
    setImmersiveForm(false);
  }, [active]);

  // No personality counterpart to the language restart below: a
  // persona picked mid-conversation is applied on the robot in place by
  // the personality store, without stopping the conversation app.
  const { restartConversation } = session;

  // Mid-conversation language switch: `composeInstructions()` (in the engine)
  // reads the active language lazily from the store, so the only
  // thing this panel needs to do on a language change is drop the
  // live realtime client and bring it back. The next handshake then
  // picks up the new prompt fragment automatically.
  //
  // Skip rules:
  //   - first render: the store emits its bootstrap value before any
  //     real user action, restarting on it would tear down a freshly
  //     established session for nothing.
  //   - no actual change: the store fires for every mutation, but
  //     `setActiveLanguageId` is itself a no-op when the id matches,
  //     so this guard is purely a belt-and-braces.
  //   - engine not live: a future `startConversation()` will pull
  //     the fresh language on its own, no need to restart from
  //     `released` / `idle`.
  const activeLanguageId = useActiveLanguageId();
  const previousLanguageIdRef = useRef<string | null>(null);
  useEffect(() => {
    const previous = previousLanguageIdRef.current;
    previousLanguageIdRef.current = activeLanguageId;
    if (previous === null) return;
    if (previous === activeLanguageId) return;
    if (!live) return;
    void restartConversation().catch(err => {
      console.warn('[conversation-panel] restartConversation (language) threw:', err);
    });
  }, [activeLanguageId, live, restartConversation]);

  const handleToggleMute = (): void => {
    session.setMicMuted(!session.micMuted);
  };

  /**
   * Tap on the orb's stop side button.
   *
   * Drops the conversation parts (D layer) only - realtime client,
   * antennas oscillator, head wobbler, audio monitors. The WebRTC
   * session stays up, motors stay enabled, the robot stays awake.
   * The engine parks back in `ready` so the user can tap the orb
   * again to restart conversation without going through the
   * connecting overlay.
   *
   * Distinct from the back / power-off button at the top of the
   * screen, which triggers `session.tearDown()` (full A+B+C+D
   * teardown + navigate away).
   */
  const handleStop = (): void => {
    void session.stopConversation().catch(err => {
      console.warn('[conversation-panel] stopConversation threw:', err);
    });
  };

  const handleOrbClick = (): void => {
    void session.triggerOrbAction().catch(err => {
      console.warn('[conversation-panel] triggerOrbAction threw:', err);
    });
  };

  return (
    <Stack
      spacing={0}
      sx={{
        alignItems: 'center',
        justifyContent: 'center',
        flex: 1,
        minHeight: 0,
        width: '100%',
        position: 'relative',
      }}
    >
      {/* SUB-HEADER: full-bleed band that hosts the personality
          hero. Visible while the picker/store is open (it stays the
          persistent "select" affordance whose chevron toggles back to
          the orb). Hidden on the create funnel's full-panel screens, so
          the body slot expands to fill the freed space. */}
      <Box
        sx={{
          width: '100vw',
          mx: 'calc(50% - 50vw)',
          flexShrink: 0,
          bgcolor: 'background.default',
          borderBottom: t => `1px solid ${t.palette.divider}`,
          // Hidden on the create funnel's full-panel screens, so the
          // body slot below expands to fill the freed space (the app's
          // top bar stays put either way).
          display: immersiveForm ? 'none' : 'block',
          // Let the persona avatar disc spill slightly past the band's
          // bottom divider and paint OVER the body slot below it.
          position: 'relative',
          zIndex: 1,
        }}
      >
        <Box sx={{ maxWidth: 720, mx: 'auto' }}>
          {/* Reachable during a conversation too: the user can reread
              the personas while Reachy talks, and a pick is applied
              on the robot in place (see `setActivePersonality`). */}
          <PersonalityPill
            open={pickerOpen}
            onToggle={togglePicker}
            onCreate={toggleForm}
            creating={formMode?.kind === 'create'}
            editingPersona={formMode?.kind === 'edit' ? formMode.persona : null}
          />
        </Box>
      </Box>
      {/* BODY SLOT: either the orb area or the persona picker grid.
          They share the same flex slot below the sub-header so the
          grid takes EXACTLY the same vertical real estate the orb
          area normally occupies - no overlay, no shifting layout.
          The orb sub-tree is kept mounted (display: none when the
          picker is open) so the engine's audio level monitors keep
          their `orbRef` target across the swap and don't have to
          re-attach when the user closes the picker. */}
      <Box
        sx={{
          flex: 1,
          minHeight: 0,
          width: '100%',
          display: 'flex',
          flexDirection: 'column',
          position: 'relative',
        }}
      >
        {/* Three-row grid (`1fr auto 1fr`) so the orb itself is
            vertically centered in the body slot, not the
            "orb + caption + toast" block as a whole. The two
            `1fr` spacer rows above and below the orb take equal
            shares of the remaining space, which mathematically
            anchors the orb's centre on the slot's centre line.
            The caption + toast sit at the TOP of the third row
            (`alignSelf: 'start'`), so they hang just under the
            orb without pulling its centre upwards.
            Prior layout was a single column flex with
            `justifyContent: 'center'` and `spacing={2}`, which
            centred the whole stack (orb + caption + toast) and
            therefore placed the orb visibly above the geometric
            centre of the slot - the bug the user reported. */}
        <Box
          sx={{
            flex: 1,
            minHeight: 0,
            width: '100%',
            pt: 1.5,
            pb: 3,
            display: pickerOpen || formOpen ? 'none' : 'grid',
            gridTemplateRows: '1fr auto 1fr',
            justifyItems: 'center',
          }}
        >
          {/* Top spacer: balances the third row so the orb stays
              centred regardless of caption / toast content. */}
          <Box />
          <Stack
            direction="row"
            spacing={1.25}
            sx={{
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <MuteSideButton
              live={live}
              micMuted={session.micMuted}
              onToggleMute={handleToggleMute}
            />
            <Box sx={{ position: 'relative' }}>
              {/* The accessory on the NFC reader, above the orb on the
                  same ring as the mic and stop buttons: same 52 px
                  size, same 10 px gap (the row's `spacing`). It grows
                  out of the orb's centre like they do; before the orb in
                  the DOM so the orb covers it on the way. */}
              {accessory && onOpenAccessory && onLinkAccessory && onUnlinkAccessory && (
                <Box
                  aria-hidden={!hatShown}
                  sx={{
                    position: 'absolute',
                    left: '50%',
                    bottom: hatShown ? 'calc(100% + 10px)' : '50%',
                    transform: hatShown
                      ? 'translate(-50%, 0) scale(1)'
                      : 'translate(-50%, 50%) scale(0.55)',
                    opacity: hatShown ? 1 : 0,
                    pointerEvents: hatShown ? 'auto' : 'none',
                    transition: 'bottom 0.25s ease, opacity 0.25s ease, transform 0.25s ease',
                  }}
                >
                  <AccessoryBadge
                    visible={hatShown}
                    accessory={accessory}
                    activePersonality={toRobotPersonalityName(activePersonalityId)}
                    activePersonalityName={activePersona.name}
                    canLink={activeOnRobot}
                    onOpen={onOpenAccessory}
                    onLink={() => onLinkAccessory(toRobotPersonalityName(activePersonalityId))}
                    onUnlink={onUnlinkAccessory}
                  />
                </Box>
              )}
              <ConversationOrb
                state={orbState}
                audioRef={orbRef}
                ariaLabel="Conversation"
                onClick={handleOrbClick}
              />
            </Box>
            <StopSideButton live={live} onStop={handleStop} />
          </Stack>
          {/* Caption + toast anchored at the top of the bottom
              spacer row, just under the orb. `alignSelf: 'start'`
              keeps them flush to the orb's bottom edge (plus the
              `mt` breathing room) while the spacer row absorbs
              the leftover vertical space, so a longer caption or
              a toast appearing doesn't push the orb around. */}
          <Stack
            spacing={1}
            sx={{
              alignItems: 'center',
              alignSelf: 'start',
              mt: 2,
            }}
          >
            <ConversationCaption
              state={orbState}
              message={
                session.conversationState === 'stopping'
                  ? 'Ending conversation'
                  : session.errorMessage
              }
            />
            <ConversationToolToast
              label={session.toolToastLabel}
              variant={session.toolToastVariant}
            />
            <ConversationToolToast label={accessoryToast} icon={<HatIcon size={14} />} />
          </Stack>
        </Box>

        {pickerOpen && !formOpen && (
          <PersonalityStore
            onCreate={() => setFormMode({ kind: 'create' })}
            onEdit={openEdit}
            onPicked={handlePicked}
            editMode={storeEditMode}
            onEditModeChange={setStoreEditMode}
          />
        )}

        {/* Persona authoring form, EMBEDDED in the body slot (below the
            always-visible personality band, not as a full-screen
            overlay) so the band stays put and its "✕" remains the way
            out. Keyed by target so switching create<->edit (or between
            two personas) remounts the form with fresh field state.
              - create/edit success ("Save & use") -> close form AND
                picker: the saved persona is now active and mirrored on
                the band (cooking cue included), so the user lands back
                on the orb ready to talk to it - consistent with the
                picker's own close-on-pick behaviour.
              - delete -> close form only, back to the picker where the
                card is now gone. */}
        {formMode && (
          <CreatePersonalityModal
            key={formMode.kind === 'edit' ? formMode.persona.id : 'create'}
            embedded
            onImmersiveChange={setImmersiveForm}
            editing={formMode.kind === 'edit' ? formMode.persona : null}
            onCancel={closeForm}
            onCreated={() => {
              setPickerOpen(false);
              closeForm();
            }}
            onDeleted={closeForm}
          />
        )}
      </Box>
      {/* The engine-host inert div used to live here for legacy
          API compat with `mountConversation(root, opts)`. The hook
          now creates its own detached root so the panel doesn't
          need to expose any DOM to the engine. */}
      <Box aria-hidden="true" sx={{ display: 'none' }} />
    </Stack>
  );
}

/**
 * Collapse the engine's two state machines (connection + conversation)
 * onto the smaller visual vocabulary the orb knows.
 *
 * The connection state takes precedence: `error` and the bring-up /
 * idle transport states don't depend on the conversation FSM. Only
 * once the connection is `live` does the orb reflect the conversation
 * FSM (idle = "tap to start", the rest pass through). `released` maps
 * to `idle` so the orb shows a neutral state during a handoff.
 *
 * Exported for unit testing.
 */
export function mapToOrb(
  connectionState: ConnectionState,
  conversationState: ConversationState,
): OrbState {
  if (connectionState === 'error') return 'error';
  switch (connectionState) {
    case 'connecting':
    case 'selecting':
    case 'starting':
      return 'connecting';
    case 'signed-out':
    case 'authenticated':
    case 'connected':
    case 'released':
      return 'idle';
    case 'live':
      break;
    default:
      return 'idle';
  }
  // Connection is `live`: the orb reflects the conversation FSM.
  switch (conversationState) {
    // `starting` / `stopping` reuse the connecting spinner so the orb
    // shows immediate feedback during bring-up / the gentle teardown
    // after the stop tap. The caption disambiguates ("Ending
    // conversation", see below).
    case 'starting':
    case 'stopping':
      return 'connecting';
    case 'listening':
      return 'listening';
    case 'user-speaking':
      return 'user-speaking';
    case 'processing':
      return 'processing';
    case 'ai-speaking':
      return 'ai-speaking';
    case 'idle':
    default:
      return 'ready';
  }
}
