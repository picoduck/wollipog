import React, { useId, useRef, useState } from "react";
import type { DictationKeySource, DictationView } from "@wollipog/protocol";
import { ApiError } from "../api.js";
import { useApi } from "../api-context.js";
import { Modal } from "./common.js";
import { useFeedback } from "./FeedbackProvider.js";
import { FieldError } from "./FieldError.js";
import { Notice } from "./Notice.js";
import { plainFailure, type PlainFailure } from "./session-titles.js";
import { BusyButton } from "./ui/BusyButton.js";
import { ChoiceRows } from "./ui/ChoiceControls.js";
import { useSecretInput } from "./ui/secret-input.js";

const OWNERS: Record<DictationKeySource, { title: string; saved: string; removed: string }> = {
  personal: {
    title: "Your Key",
    saved: "Saved. Only you use it.",
    removed: "Your key was deleted.",
  },
  organization: {
    title: "Organization's Key",
    saved: "Saved. Everyone in this organization without their own key uses it.",
    removed: "The organization's key was deleted.",
  },
};

/**
 * The OpenRouter keys dictation can use, and a field that adds or replaces one. A key is write-only:
 * it goes once to the server and is never returned, so the dialog can only say that one is saved.
 *
 * Only Me is chosen first, so sharing an OpenRouter bill is always deliberate, and only an owner or
 * admin is offered the choice at all.
 */
export function DictationKeyDialog({ view, onView, onClose, returnFocusRef }: {
  view: DictationView;
  onView: (view: DictationView) => void;
  onClose: () => void;
  returnFocusRef: { current: HTMLElement | null };
}) {
  const api = useApi();
  const { confirm } = useFeedback();
  const ids = useId();
  // Read once on Save and cleared afterwards, never in state or the DOM (#3814).
  const apiKey = useSecretInput();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [owner, setOwner] = useState<DictationKeySource>("personal");
  const [error, setError] = useState<string | null>(null);
  const [failure, setFailure] = useState<PlainFailure | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [pending, setPending] = useState<"save" | DictationKeySource | null>(null);
  const busy = pending !== null;
  const replaces = view.keys[owner];

  const run = async (kind: NonNullable<typeof pending>, sentence: string, action: () => Promise<void>) => {
    setPending(kind);
    setFailure(null);
    setDone(null);
    try {
      await action();
    } catch (cause) {
      // The server names what is wrong with the key itself.
      if (kind === "save" && cause instanceof ApiError && cause.code === "dictation_invalid_request") setError(cause.message);
      else setFailure(plainFailure(cause, sentence));
    } finally {
      setPending(null);
    }
  };
  const save = async () => {
    if (busy) return;
    const key = apiKey.read().trim();
    if (!key) {
      setError("Enter an OpenRouter API key.");
      inputRef.current?.focus();
      return;
    }
    await run("save", "The key wasn't saved.", async () => {
      onView(await api.saveDictationKey(owner, key));
      apiKey.clear();
      onClose();
    });
  };
  const remove = async (source: DictationKeySource) => {
    if (busy || !await confirm({
      title: "Delete API Key",
      message: source === "personal"
        ? "Your OpenRouter key is deleted from this Wollipog server. This cannot be undone."
        : "The organization's OpenRouter key is deleted, and people without their own key can't dictate. This cannot be undone.",
      confirmLabel: "Delete API Key",
      tone: "danger",
    })) return;
    await run(source, "The key wasn't deleted.", async () => {
      onView(await api.deleteDictationKey(source));
      setDone(OWNERS[source].removed);
    });
  };

  const saved = (["personal", "organization"] as const).filter((source) => view.keys[source]);
  return (
    <Modal
      title="OpenRouter API Key"
      description="OpenRouter charges the key's account for transcription and cleanup."
      onClose={() => { if (!busy) onClose(); }}
      returnFocusRef={returnFocusRef}
      footer={(
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          <BusyButton className="btn primary" type="submit" form={`${ids}-form`} busy={pending === "save"} progress="Saving the key…" disabled={busy && pending !== "save"}>
            {replaces ? "Replace Key" : "Save Key"}
          </BusyButton>
        </>
      )}
    >
      <form id={`${ids}-form`} className="form" noValidate onSubmit={(event) => { event.preventDefault(); void save(); }}>
        {saved.map((source) => (
          <div className="field" key={source}>
            <span>{OWNERS[source].title}</span>
            <div className="title-endpoint-secret">
              <p className="title-endpoint-secret-text" id={`${ids}-${source}`}>{OWNERS[source].saved}</p>
              {(source === "personal" || view.canManageOrganizationKey) && (
                <BusyButton
                  className="btn sm ghost danger"
                  aria-haspopup="dialog"
                  aria-label={`Delete ${OWNERS[source].title}…`}
                  aria-describedby={`${ids}-${source}`}
                  busy={pending === source}
                  progress="Deleting the key…"
                  disabled={busy && pending !== source}
                  onClick={() => void remove(source)}
                >
                  Delete…
                </BusyButton>
              )}
            </div>
          </div>
        ))}
        {view.canManageOrganizationKey && (
          <div className="field">
            <span id={`${ids}-owner`}>Who Can Use It</span>
            <ChoiceRows
              label="Who Can Use It"
              labelledBy={`${ids}-owner`}
              value={owner}
              onChange={(next) => { if (!busy) setOwner(next); }}
              options={[
                { value: "personal", title: "Only Me", description: "Only your own dictation uses this key." },
                { value: "organization", title: "Everyone in This Organization", description: "Its account pays for everyone who has no key of their own." },
              ]}
            />
          </div>
        )}
        <div className="field">
          <label htmlFor={`${ids}-key`}>{replaces ? "New API Key" : "API Key"}</label>
          <input
            ref={(node) => {
              inputRef.current = node;
              apiKey.ref(node);
            }}
            id={`${ids}-key`}
            type="password"
            autoComplete="off"
            placeholder="sk-or-…"
            disabled={busy}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? `${ids}-error` : `${ids}-helper`}
            onChange={(event) => {
              if (apiKey.remember(event)) setError(null);
            }}
          />
          {error
            ? <FieldError id={`${ids}-error`}>{error}</FieldError>
            : (
              <p className="field-helper" id={`${ids}-helper`}>
                {replaces ? `Replaces ${owner === "personal" ? "your saved key" : "the organization's saved key"}. ` : ""}
                The key is stored on this Wollipog server and never shown again.
              </p>
            )}
        </div>
        {/* Always in the DOM, so the polite region exists before it has something to say. */}
        <div role="status" className={done ? undefined : "sr-only"}>
          {done && <Notice tone="success" compact>{done}</Notice>}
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
