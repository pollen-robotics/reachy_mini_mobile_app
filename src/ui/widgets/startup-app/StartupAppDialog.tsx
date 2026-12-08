/**
 * Choose what Reachy starts by itself: one app, started when Reachy starts,
 * when its antennas are touched, or both. Opened from Settings (for the app
 * set today, or the conversation when nothing is) and from an installed
 * app's sheet (to make it that app). Says which app it replaces, and reads
 * the setting again on open, so "today" is what the robot holds now.
 */
import { useEffect, useState } from 'react';
import {
  Alert,
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  FormControlLabel,
  FormGroup,
} from '@mui/material';

import { CONV_APP_NAME, type StartupTrigger } from '@/features/conv-app/client';
import { describeTriggers, OFFERED_TRIGGERS } from '@/features/conv-app/startup-app';
import type { StartupAppHandle } from '@/features/conv-app/useStartupApp';
import { useAndroidBack } from '@/shared/tauri/useAndroidBack';
import { TYPO } from '@/ui/design/tokens';

const TRIGGER_LABELS: Partial<Record<StartupTrigger, string>> = {
  boot: 'When Reachy starts',
  antenna: 'When its antennas are touched',
};

/** How the startup app is named in a sentence: the conversation by its tab's name. */
export function startupAppLabel(name: string, displayName: (name: string) => string): string {
  return name === CONV_APP_NAME ? 'Conversation' : displayName(name);
}

interface StartupAppDialogProps {
  open: boolean;
  /** Entry name of the app to start by itself. */
  app: string;
  startup: StartupAppHandle;
  /** User-facing name of an installed app, from its entry name. */
  displayName: (name: string) => string;
  onClose: () => void;
}

export default function StartupAppDialog(props: StartupAppDialogProps) {
  useAndroidBack(props.open, props.onClose);
  return (
    <Dialog open={props.open} onClose={props.onClose} fullWidth maxWidth="xs">
      {/* Mounted only while open, so each opening starts from the robot's setting. */}
      {props.open && <StartupAppForm {...props} />}
    </Dialog>
  );
}

function StartupAppForm({ app, startup, displayName, onClose }: StartupAppDialogProps) {
  const { setting, choosesTriggers, busy, error, refresh, save } = startup;
  const isCurrent = setting?.name === app;
  const [triggers, setTriggers] = useState<StartupTrigger[]>(() =>
    isCurrent && setting ? setting.triggers : ['antenna']
  );
  const label = (name: string) => startupAppLabel(name, displayName);
  const title = label(app);

  // Another phone or the REST API may have changed it since the link came up.
  useEffect(() => refresh(), [refresh]);

  const toggle = (trigger: StartupTrigger, on: boolean) =>
    setTriggers(current =>
      on ? [...current.filter(t => t !== trigger), trigger] : current.filter(t => t !== trigger)
    );

  const apply = async (name: string | null) => {
    if (await save(name, triggers)) onClose();
  };

  let today: string;
  if (setting === null || setting.name === null) today = 'Today, nothing starts by itself.';
  else if (isCurrent) today = `${title} starts ${describeTriggers(setting.triggers)}.`;
  else
    today = `Today, ${label(setting.name)} starts ${describeTriggers(setting.triggers)}. Reachy starts one app by itself: ${title} will replace it.`;

  return (
    <>
      <DialogTitle sx={{ fontSize: TYPO.lg }}>Start {title} by itself</DialogTitle>
      <DialogContent>
        <DialogContentText sx={{ fontSize: TYPO.body, mb: 1.5 }}>{today}</DialogContentText>
        {choosesTriggers ? (
          <FormGroup>
            {OFFERED_TRIGGERS.map(trigger => (
              <FormControlLabel
                key={trigger}
                label={TRIGGER_LABELS[trigger]}
                control={
                  <Checkbox
                    checked={triggers.includes(trigger)}
                    disabled={busy}
                    onChange={(_, on) => toggle(trigger, on)}
                  />
                }
              />
            ))}
          </FormGroup>
        ) : (
          <DialogContentText sx={{ fontSize: TYPO.body }}>
            It starts when its antennas are touched.
          </DialogContentText>
        )}
        {error && (
          <Alert severity="error" sx={{ mt: 1.5 }}>
            {error}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        {isCurrent && (
          <Button color="error" disabled={busy} onClick={() => void apply(null)}>
            Turn off
          </Button>
        )}
        <Button onClick={onClose}>Cancel</Button>
        <Button
          disabled={busy || setting === null || (choosesTriggers && triggers.length === 0)}
          onClick={() => void apply(app)}
        >
          {isCurrent ? 'Save' : setting?.name ? 'Replace' : 'Turn on'}
        </Button>
      </DialogActions>
    </>
  );
}
