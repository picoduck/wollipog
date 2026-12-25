import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  DICTATION_CLEANUP_MODELS,
  DICTATION_TRANSCRIPTION_MODELS,
  dictationVocabularyError,
  isDictationModelId,
  MAX_DICTATION_VOCABULARY_TERMS,
  parseDictationVocabulary,
  type DictationModelsView,
  type DictationSettings as Settings,
  type DictationView,
} from "@wollipog/protocol";
import { ApiError } from "../api.js";
import { useApi } from "../api-context.js";
import { setDictationAccess } from "../dictation-access.js";
import { dictationFailure } from "../dictation-job.js";
import { useInstanceScope } from "../instance-scope.js";
import type { SettingsFocus } from "../navigation.js";
import { Modal } from "./common.js";
import { DictationKeyDialog } from "./DictationKeyDialog.js";
import { FieldError } from "./FieldError.js";
import { ChevronRightIcon } from "./Icons.js";
import { Notice } from "./Notice.js";
import { plainFailure, type PlainFailure } from "./session-titles.js";
import { BusyButton } from "./ui/BusyButton.js";
import type { SelectOption } from "./ui/ChoiceControls.js";
import { ActionRow, SAVED_MS, SelectRow, SettingsGroup, StaticRow, type RowFailure } from "./ui/SettingsRows.js";

const OFF = "off";
const OTHER = "other";
const DETECT = "detect";

/** Languages the recommended models all transcribe, by their ISO 639-1 codes. */
const LANGUAGES: readonly (readonly [string, string])[] = [
  ["ar", "Arabic"], ["zh", "Chinese"], ["cs", "Czech"], ["da", "Danish"], ["nl", "Dutch"], ["en", "English"],
  ["fi", "Finnish"], ["fr", "French"], ["de", "German"], ["el", "Greek"], ["he", "Hebrew"], ["hi", "Hindi"],
  ["hu", "Hungarian"], ["id", "Indonesian"], ["it", "Italian"], ["ja", "Japanese"], ["ko", "Korean"],
  ["no", "Norwegian"], ["pl", "Polish"], ["pt", "Portuguese"], ["ro", "Romanian"], ["ru", "Russian"],
  ["es", "Spanish"], ["sv", "Swedish"], ["th", "Thai"], ["tr", "Turkish"], ["uk", "Ukrainian"], ["vi", "Vietnamese"],
];

type Kind = "transcription" | "cleanup";
type Row = keyof Settings;

const MODELS = {
  transcription: { title: "Transcription Model", dialog: "Other Transcription Model", recommended: DICTATION_TRANSCRIPTION_MODELS },
  cleanup: { title: "Cleanup Model", dialog: "Other Cleanup Model", recommended: DICTATION_CLEANUP_MODELS },
} as const;

/** The recommended models, the person's own choice when it is not one of them, and Other Model…. */
function modelOptions(kind: Kind, chosen: string | null, models: DictationModelsView | null): SelectOption<string>[] {
  const { recommended } = MODELS[kind];
  const options: SelectOption<string>[] = recommended.map(({ id, name }, index) => {
    const gone = models?.[kind].find((model) => model.id === id)?.available === false;
    return {
      value: id,
      label: name,
      description: index === 0 ? `Default. ${id}` : id,
      group: "Recommended",
      ...(gone ? { disabled: true, disabledReason: "OpenRouter no longer offers this model." } : {}),
    };
  });
  if (chosen !== null && !recommended.some(({ id }) => id === chosen)) options.push({ value: chosen, label: chosen, group: "Your Model" });
  options.push({ value: OTHER, label: "Other Model…", description: "Use any OpenRouter model by its ID.", separator: true });
  if (kind === "cleanup") options.push({ value: OFF, label: "Off", description: "Your words are added as they are transcribed." });
  return options;
}

export function DictationSettings({ focus }: { focus?: SettingsFocus }) {
  const instanceScope = useInstanceScope();
  return <DictationSettingsEditor key={instanceScope} focus={focus} />;
}

/**
 * Settings › Behavior › Voice Dictation: whose OpenRouter key is used, and how this person's speech
 * becomes text. Each choice saves at once (§8.6); the key, another model's id and the vocabulary are
 * entered in a dialog.
 */
function DictationSettingsEditor({ focus }: { focus?: SettingsFocus }) {
  const api = useApi();
  const [view, setView] = useState<DictationView | null>(null);
  const [models, setModels] = useState<DictationModelsView | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [failure, setFailure] = useState<(PlainFailure & { retry: () => void }) | null>(null);
  const [saving, setSaving] = useState<Row | null>(null);
  const [saved, setSaved] = useState<Row | null>(null);
  const [dialog, setDialog] = useState<Kind | "key" | "vocabulary" | null>(null);
  const keyRef = useRef<HTMLButtonElement>(null);
  const vocabularyRef = useRef<HTMLButtonElement>(null);
  const test = useDictationTest();

  /** Every answer from the server also tells the mics of this page whether there is a key. */
  const show = useCallback((next: DictationView) => {
    setView(next);
    setDictationAccess(api, next);
  }, [api]);

  const load = useCallback(async (live: () => boolean) => {
    setFailure(null);
    try {
      const next = await api.dictation();
      if (live()) show(next);
    } catch (cause) {
      if (!live()) return;
      if (cause instanceof ApiError && cause.status === 404) setUnsupported(true);
      else setFailure({ ...plainFailure(cause, "Couldn't load Voice Dictation."), retry: () => void load(live) });
    }
  }, [api, show]);
  useEffect(() => {
    let live = true;
    void load(() => live);
    return () => { live = false; };
  }, [load]);

  // OpenRouter is asked about its models only once there is a key to use them with.
  const hasKey = view !== null && view.keys.inUse !== null;
  useEffect(() => {
    if (!hasKey) return;
    let live = true;
    api.dictationModels().then((next) => { if (live) setModels(next); }, () => undefined);
    return () => { live = false; };
  }, [api, hasKey]);

  useEffect(() => {
    if (!saved) return;
    const timer = window.setTimeout(() => setSaved(null), SAVED_MS);
    return () => window.clearTimeout(timer);
  }, [saved]);

  // Open Settings in the red mic's explanation leads to the key.
  const ready = view !== null;
  useEffect(() => {
    if (focus?.target !== "voice-dictation" || !ready) return;
    if (document.activeElement?.closest('[aria-modal="true"]')) return;
    keyRef.current?.focus();
    keyRef.current?.scrollIntoView?.({ block: "center" });
  }, [focus, ready]);

  if (unsupported) {
    return (
      <SettingsGroup title="Voice Dictation" scope="Your Account">
        <StaticRow title="Not Available" description="Update Wollipog to use voice dictation." />
      </SettingsGroup>
    );
  }

  const settings = view?.settings;
  /** Saves one changed choice; rejects with the server's answer. */
  const put = async (change: Partial<Settings>) => {
    if (!settings) return;
    show(await api.updateDictation(change));
    setFailure(null);
    setSaved(Object.keys(change)[0] as Row);
  };
  const save = async (change: Partial<Settings>) => {
    setSaving(Object.keys(change)[0] as Row);
    setSaved(null);
    setFailure(null);
    try {
      await put(change);
    } catch (cause) {
      setFailure({ ...plainFailure(cause, "Voice Dictation wasn't saved."), retry: () => void save(change) });
    } finally {
      setSaving(null);
    }
  };
  const modelChange = (kind: Kind, model: string): Partial<Settings> =>
    kind === "transcription" ? { transcriptionModel: model } : { cleanup: { kind: "openrouter", model } };
  const row = (name: Row) => ({
    disabled: !settings || saving !== null,
    busy: settings ? saving === name : !failure,
    busyLabel: settings ? undefined : "Loading your choice…",
    saved: saved === name,
  });
  const modelRow = (kind: Kind, chosen: string | null, description: string) => (
    <SelectRow
      title={MODELS[kind].title}
      description={description}
      options={modelOptions(kind, chosen, models)}
      value={chosen ?? OFF}
      onChange={(value) => {
        if (value === OTHER) setDialog(kind);
        else if (value === (chosen ?? OFF)) return;
        else void save(value === OFF ? { cleanup: { kind: "off" } } : modelChange(kind, value));
      }}
      menuWidth={360}
      {...row(kind === "transcription" ? "transcriptionModel" : "cleanup")}
    />
  );
  const groupFailure: RowFailure | null = failure && {
    message: failure.message, ...(failure.detail ? { detail: failure.detail } : {}), onRetry: failure.retry,
  };
  const language = settings?.language ?? null;
  const languages: SelectOption<string>[] = [
    { value: DETECT, label: "Detect Automatically" },
    ...LANGUAGES.map(([value, label], index) => ({ value, label, ...(index === 0 ? { separator: true } : {}) })),
    ...(language !== null && !LANGUAGES.some(([code]) => code === language) ? [{ value: language, label: language.toUpperCase() }] : []),
  ];
  return (
    <>
      <SettingsGroup
        title="Voice Dictation"
        scope="Your Account"
        failure={groupFailure}
        foot={(
          <details className="disclosure inline">
            <summary><ChevronRightIcon size={14} className="disclosure-chevron" />About Voice Dictation</summary>
            <div className="disclosure-body">
              <p>Your recording and its transcript go through this Wollipog server to OpenRouter and the providers of the models you choose. Wollipog keeps neither.</p>
              <p>OpenRouter charges the account of the key in use. Your own key is always used before the organization's.</p>
            </div>
          </details>
        )}
      >
        <ActionRow
          title="OpenRouter API Key"
          description={!view ? undefined
            : view.keys.inUse === "personal" ? "Using your key."
              : view.keys.inUse === "organization" ? "Using the organization's key."
                : "Voice dictation needs a key from OpenRouter."}
          actionLabel={hasKey ? "Manage…" : "Add Key…"}
          hasPopup="dialog"
          buttonRef={keyRef}
          disabled={!view}
          onAction={() => setDialog("key")}
        />
        {modelRow("transcription", settings?.transcriptionModel ?? DICTATION_TRANSCRIPTION_MODELS[0]!.id, "Turns your speech into words.")}
        {modelRow("cleanup", settings?.cleanup.kind === "off" ? null : settings?.cleanup.model ?? DICTATION_CLEANUP_MODELS[0]!.id,
          "Removes filler words and adds punctuation, paragraphs and lists.")}
        <SelectRow
          title="Language"
          description="Choose one if yours is often mistaken for another."
          options={languages}
          value={language ?? DETECT}
          onChange={(value) => { if (value !== (language ?? DETECT)) void save({ language: value === DETECT ? null : value }); }}
          {...row("language")}
        />
        <ActionRow
          title="Vocabulary"
          description={settings && (saved === "vocabulary" ? "Saved." : settings.vocabulary.length === 0
            ? "Add names and terms to spell exactly."
            : `${settings.vocabulary.length} ${settings.vocabulary.length === 1 ? "term" : "terms"} to spell exactly.`)}
          actionLabel="Edit…"
          hasPopup="dialog"
          buttonRef={vocabularyRef}
          disabled={!settings || saving !== null}
          onAction={() => setDialog("vocabulary")}
        />
        <ActionRow
          title="Test Dictation"
          description={test.result ?? "Runs a short recorded speech through both models."}
          actionLabel="Run Test"
          disabled={!hasKey || saving !== null}
          pending={{ busy: test.running, progress: "Testing dictation…" }}
          onAction={test.run}
        />
      </SettingsGroup>
      <span className="sr-only" role="status">{test.result}</span>
      {dialog === "key" && view && (
        <DictationKeyDialog view={view} onView={show} onClose={() => setDialog(null)} returnFocusRef={keyRef} />
      )}
      {(dialog === "transcription" || dialog === "cleanup") && (
        <OtherModelDialog
          title={MODELS[dialog].dialog}
          onSave={(model) => put(modelChange(dialog, model))}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === "vocabulary" && settings && (
        <VocabularyDialog
          vocabulary={settings.vocabulary}
          onSave={(vocabulary) => put({ vocabulary })}
          onClose={() => setDialog(null)}
          returnFocusRef={vocabularyRef}
        />
      )}
    </>
  );
}

/** Runs a short bundled recording through both steps, as the mic does, and says what came back. */
function useDictationTest(): { running: boolean; result: string | null; run: () => void } {
  const api = useApi();
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  const run = async () => {
    const controller = new AbortController();
    abort.current = controller;
    setRunning(true);
    setResult(null);
    let outcome: string;
    try {
      const wav = new Uint8Array(await (await fetch("/dictation-test.wav", { signal: controller.signal })).arrayBuffer());
      const startedAt = performance.now();
      const { text } = await api.dictationTranscribe(wav, controller.signal);
      const clean = text.trim() ? (await api.dictationCleanUp(text, controller.signal)).text : "";
      outcome = clean.trim()
        ? `Heard "${clean.trim()}" in ${((performance.now() - startedAt) / 1000).toFixed(1)} seconds.`
        : "The transcription model heard nothing in the test recording. Try another model.";
    } catch (cause) {
      outcome = `The test failed. ${dictationFailure(cause).reason}`;
    }
    if (controller.signal.aborted) return;
    setResult(outcome);
    setRunning(false);
  };
  return { running, result, run: () => void run() };
}

function OtherModelDialog({ title, onSave, onClose }: {
  title: string;
  onSave: (model: string) => Promise<void>;
  onClose: () => void;
}) {
  const [model, setModel] = useState("");
  return (
    <EditDialog
      title={title}
      label="Model ID"
      progress="Checking the model…"
      failed="The model wasn't saved."
      helper="Copy the ID from the model's page on OpenRouter."
      value={model}
      onChange={setModel}
      validate={() => isDictationModelId(model.trim()) ? null : "Enter a model ID such as openai/gpt-transcribe."}
      onSave={() => onSave(model.trim())}
      onClose={onClose}
      field={(props) => (
        <input {...props} autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="provider/model" maxLength={200} />
      )}
    />
  );
}

function VocabularyDialog({ vocabulary, onSave, onClose, returnFocusRef }: {
  vocabulary: string[];
  onSave: (vocabulary: string[]) => Promise<void>;
  onClose: () => void;
  returnFocusRef: { current: HTMLElement | null };
}) {
  const [text, setText] = useState(vocabulary.join("\n"));
  // Saving an unchanged list would undo one saved in another tab since this page read it.
  const save = async () => {
    const next = parseDictationVocabulary(text);
    if (next.join("\n") !== vocabulary.join("\n")) await onSave(next);
  };
  return (
    <EditDialog
      title="Vocabulary"
      label="Terms"
      progress="Saving the vocabulary…"
      failed="The vocabulary wasn't saved."
      helper={`One per line, up to ${MAX_DICTATION_VOCABULARY_TERMS}. Names, products and words that are often misheard work best.`}
      value={text}
      onChange={setText}
      validate={() => dictationVocabularyError(parseDictationVocabulary(text))}
      onSave={save}
      onClose={onClose}
      returnFocusRef={returnFocusRef}
      field={(props) => <textarea {...props} rows={10} spellCheck={false} />}
    />
  );
}

interface FieldProps {
  id: string;
  value: string;
  disabled: boolean;
  "aria-invalid": true | undefined;
  "aria-describedby": string;
  onChange: (event: { target: { value: string } }) => void;
}

/** One field in a dialog, validated on Save (§8.5) and closed once the server has it. */
function EditDialog({ title, label, helper, progress, failed, value, onChange, validate, onSave, onClose, returnFocusRef, field }: {
  title: string;
  label: string;
  helper: string;
  progress: string;
  failed: string;
  value: string;
  onChange: (value: string) => void;
  validate: () => string | null;
  onSave: () => Promise<void>;
  onClose: () => void;
  returnFocusRef?: { current: HTMLElement | null };
  field: (props: FieldProps) => React.ReactNode;
}) {
  const ids = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [failure, setFailure] = useState<PlainFailure | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (busy) return;
    setFailure(null);
    const invalid = validate();
    setError(invalid);
    if (invalid) {
      formRef.current?.querySelector<HTMLElement>("input, textarea")?.focus();
      return;
    }
    setBusy(true);
    try {
      await onSave();
      onClose();
    } catch (cause) {
      setBusy(false);
      // The server names what is wrong with the value; anything else is a failure to save it.
      if (cause instanceof ApiError && cause.code === "dictation_invalid_request") setError(cause.message);
      else setFailure(plainFailure(cause, failed));
    }
  };
  return (
    <Modal
      title={title}
      onClose={() => { if (!busy) onClose(); }}
      {...(returnFocusRef ? { returnFocusRef } : {})}
      footer={(
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          <BusyButton className="btn primary" type="submit" form={`${ids}-form`} busy={busy} progress={progress}>Save</BusyButton>
        </>
      )}
    >
      <form ref={formRef} id={`${ids}-form`} className="form" noValidate onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <div className="field">
          <label htmlFor={`${ids}-field`}>{label}</label>
          {field({
            id: `${ids}-field`,
            value,
            disabled: busy,
            "aria-invalid": error ? true : undefined,
            "aria-describedby": error ? `${ids}-error` : `${ids}-helper`,
            onChange: (event) => {
              onChange(event.target.value);
              setError(null);
            },
          })}
          {error
            ? <FieldError id={`${ids}-error`}>{error}</FieldError>
            : <p className="field-helper" id={`${ids}-helper`}>{helper}</p>}
        </div>
        {failure && (
          <Notice tone="danger" role="alert" details={failure.detail ? <code>{failure.detail}</code> : undefined}>
            {failure.message}
          </Notice>
        )}
      </form>
    </Modal>
  );
}
