import React, { useEffect, useId, useRef, useState } from "react";
import {
  SERVER_NAME_CONTROL_ERROR, hasServerNameControlCharacters, normalizeServerName, serverNameError, type ServerNameView,
} from "@wollipog/protocol";
import { ApiError } from "../api.js";
import { useApi } from "../api-context.js";
import { useInstanceScope } from "../instance-scope.js";
import { ChevronRightIcon } from "./Icons.js";
import { SAVED_MS, SettingRow, SettingsGroup, type RowFailure } from "./ui/SettingsRows.js";

/** A request that never reached Wollipog: a browser's own words for a failed fetch say nothing useful. */
export const SERVER_NAME_UNREACHABLE = "Couldn't reach Wollipog. Check the connection, then try again.";
export const SERVER_NAME_READ_ONLY = "An owner or admin of this server can change it.";

function unsupported(cause: unknown): boolean {
  return cause instanceof ApiError && (cause.status === 404 || cause.status === 405 || cause.status === 501);
}

export function ServerNameSettings() {
  const instanceScope = useInstanceScope();
  return <ServerNameEditor key={instanceScope} />;
}

/**
 * Settings › Network › Installed App (#5404): the name this server's installed web app carries, so
 * several servers installed on one phone can be told apart. An instant text row (§8.2, §8.6): it
 * saves on Enter or when focus leaves a changed field, shows its Saved check, and an invalid name's
 * sentence in the description's place. An empty field clears the name. A server that predates the
 * setting shows nothing.
 */
function ServerNameEditor() {
  const api = useApi();
  const currentApi = useRef(api);
  currentApi.current = api;
  const generation = useRef(0);
  const id = useId();
  const [view, setView] = useState<ServerNameView | null>(null);
  const [draft, setDraft] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [fieldError, setFieldError] = useState<string | null>(null);
  // A failed save keeps the exact text it sent, so Retry sends that again whatever the field shows.
  const [failure, setFailure] = useState<{ action: "load" | "save"; message: string; detail?: string; text?: string } | null>(null);
  const [saved, setSaved] = useState(false);
  const [retry, setRetry] = useState(0);
  // A save that failed without the server's answer may still have been stored, so `view` no longer
  // proves what the server holds: until a save or read confirms it, a save the admin makes is sent,
  // and Escape reads the server's name again rather than restoring one it can't vouch for.
  const unconfirmed = useRef(false);
  // Nothing saves while a read is in flight: the field it would save from is about to be replaced.
  const reading = useRef(true);
  // Escape's re-read keeps the field enabled (read-only while loading), so a focused field keeps
  // its focus: a browser drops focus from a field that is disabled and doesn't return it.
  const keepFieldDuringRead = useRef(false);

  useEffect(() => {
    const started = ++generation.current;
    reading.current = true;
    const keepField = keepFieldDuringRead.current;
    keepFieldDuringRead.current = false;
    if (!keepField) setView(null);
    setLoading(true); setFailure(null); setFieldError(null); setSaved(false); setSaving(false);
    void api.serverName().then((next) => {
      if (generation.current !== started || currentApi.current !== api) return;
      unconfirmed.current = false;
      setView(next);
      setDraft(next.serverName ?? "");
    }).catch((cause: unknown) => {
      if (generation.current !== started || currentApi.current !== api) return;
      if (unsupported(cause)) { setHidden(true); return; }
      // Without a name it can vouch for, the field takes no edits until a read succeeds.
      setView(null);
      setFailure({
        action: "load",
        message: cause instanceof ApiError ? "Couldn't load the Server Name. Try again." : SERVER_NAME_UNREACHABLE,
        ...(cause instanceof ApiError && cause.message.trim() ? { detail: cause.message.trim() } : {}),
      });
    }).finally(() => {
      if (generation.current === started && currentApi.current === api) { reading.current = false; setLoading(false); }
    });
    return () => { generation.current++; };
  }, [api, retry]);

  useEffect(() => {
    if (!saved) return;
    const timer = window.setTimeout(() => setSaved(false), SAVED_MS);
    return () => window.clearTimeout(timer);
  }, [saved]);

  // A failed save's Retry speaks for the text it sent. Once the admin edits, restores or re-keeps the
  // name, that text is no longer what they want, so Retry goes with it.
  const dropSaveFailure = () => setFailure((current) => (current?.action === "save" ? null : current));

  const save = async (text = draft) => {
    if (!view?.canConfigure || saving || reading.current) return;
    // Only an empty field clears the name. Anything typed is checked as typed, so a field of spaces
    // is an error to fix rather than a way to clear it.
    const invalid = text === "" ? null : serverNameError(text);
    if (invalid) { setFieldError(invalid); return; }
    const serverName = text === "" ? null : normalizeServerName(text);
    if (serverName === view.serverName && !unconfirmed.current) {
      setDraft(serverName ?? ""); setFieldError(null); dropSaveFailure(); return;
    }
    const started = ++generation.current;
    setSaving(true); setSaved(false); setFailure(null); setFieldError(null);
    try {
      const next = await api.setServerName({ serverName });
      if (generation.current !== started || currentApi.current !== api) return;
      unconfirmed.current = false;
      setView(next);
      setDraft(next.serverName ?? "");
      setSaved(true);
    } catch (cause) {
      if (generation.current !== started || currentApi.current !== api) return;
      // The server's own sentence for a name it refused belongs under the field; it stored nothing.
      if (cause instanceof ApiError && cause.status === 400 && cause.message.trim()) { setFieldError(cause.message.trim()); return; }
      unconfirmed.current = true;
      setFailure({
        action: "save",
        text,
        message: cause instanceof ApiError ? "The Server Name wasn't saved. Try again." : SERVER_NAME_UNREACHABLE,
        ...(cause instanceof ApiError && cause.message.trim() ? { detail: cause.message.trim() } : {}),
      });
    } finally {
      if (generation.current === started && currentApi.current === api) setSaving(false);
    }
  };

  if (hidden) return null;
  const readOnly = view !== null && !view.canConfigure;
  const groupFailure: RowFailure | null = failure ? {
    message: failure.message,
    ...(failure.detail ? { detail: failure.detail } : {}),
    onRetry: () => {
      if (failure.action === "save" && failure.text !== undefined) { setDraft(failure.text); void save(failure.text); }
      else setRetry((value) => value + 1);
    },
  } : null;
  const titleId = `${id}-title`;
  const descriptionId = `${id}-desc`;
  const errorId = `${id}-error`;
  return (
    <SettingsGroup
      title="Installed App"
      scope="This Server"
      failure={groupFailure}
      foot={(
        <details className="disclosure inline">
          <summary><ChevronRightIcon size={14} className="disclosure-chevron" />About the Server Name</summary>
          <div className="disclosure-body">
            <p>Installing Wollipog from this server's address names the app after it, so apps for different servers can sit side by side on a home screen.</p>
            <p>Apps already installed pick up a new name when the browser next checks, which can take a day. Reinstall to see it at once.</p>
            <p>Anyone who can reach this server's address can read this name, because browsers load the app's details without signing in.</p>
          </div>
        </details>
      )}
    >
      <SettingRow
        title="Server Name"
        titleId={titleId}
        description={readOnly
          ? SERVER_NAME_READ_ONLY
          : "Names this server's installed app. Home screens show about 12 characters. Leave empty for Wollipog."}
        descriptionId={descriptionId}
        error={fieldError}
        errorId={errorId}
        busy={loading || saving}
        busyLabel={loading ? "Loading the server's name…" : undefined}
        saved={saved}
        control={(
          <span className="field">
            <input
              className={readOnly ? "is-read-only" : undefined}
              // Held while a save is pending, so its answer can't replace a newer edit.
              readOnly={readOnly || saving || loading}
              disabled={view === null}
              autoComplete="off"
              spellCheck={false}
              placeholder="Wollipog"
              value={draft}
              aria-labelledby={titleId}
              aria-describedby={fieldError ? errorId : descriptionId}
              aria-invalid={fieldError ? true : undefined}
              // An edit makes the last save's check stale; it stops speaking for what the field holds.
              onChange={(event) => { setDraft(event.currentTarget.value); setFieldError(null); setSaved(false); dropSaveFailure(); }}
              // A reason under the field stands until the field changes: leaving it, or pressing Enter,
              // never saves past it (a refused paste leaves the field as it was, perhaps empty).
              onBlur={() => { if (fieldError === null) void save(); }}
              // A single-line field drops pasted line breaks before anything reads its value, so the
              // clipboard text is checked here: a pasted name is refused, not silently joined.
              onPaste={(event) => {
                if (!hasServerNameControlCharacters(event.clipboardData.getData("text"))) return;
                event.preventDefault();
                setFieldError(SERVER_NAME_CONTROL_ERROR);
                setSaved(false);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") { event.preventDefault(); if (fieldError === null) void save(); }
                // Not while saving: the pending request still speaks for the text it sent.
                // Not while a read is in flight either: a second read would discard the first's answer.
                if (event.key === "Escape" && view && !saving && !reading.current) {
                  setFieldError(null); dropSaveFailure();
                  // After a lost answer, the saved name may be one this tab never saw (or another tab
                  // has saved since): ask the server instead of writing back what this tab cached.
                  if (unconfirmed.current) {
                    reading.current = true; keepFieldDuringRead.current = true; setRetry((value) => value + 1);
                  }
                  else setDraft(view.serverName ?? "");
                }
              }}
            />
          </span>
        )}
      />
    </SettingsGroup>
  );
}
