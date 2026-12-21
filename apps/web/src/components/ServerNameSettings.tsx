import React, { useEffect, useId, useRef, useState } from "react";
import { normalizeServerName, serverNameError, type ServerNameView } from "@wollipog/protocol";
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
  const [failure, setFailure] = useState<{ action: "load" | "save"; message: string; detail?: string } | null>(null);
  const [saved, setSaved] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const started = ++generation.current;
    setView(null); setLoading(true); setFailure(null); setFieldError(null); setSaved(false); setSaving(false);
    void api.serverName().then((next) => {
      if (generation.current !== started || currentApi.current !== api) return;
      setView(next);
      setDraft(next.serverName ?? "");
    }).catch((cause: unknown) => {
      if (generation.current !== started || currentApi.current !== api) return;
      if (unsupported(cause)) { setHidden(true); return; }
      setFailure({
        action: "load",
        message: cause instanceof ApiError ? "Couldn't load the Server Name. Try again." : SERVER_NAME_UNREACHABLE,
        ...(cause instanceof ApiError && cause.message.trim() ? { detail: cause.message.trim() } : {}),
      });
    }).finally(() => {
      if (generation.current === started && currentApi.current === api) setLoading(false);
    });
    return () => { generation.current++; };
  }, [api, retry]);

  useEffect(() => {
    if (!saved) return;
    const timer = window.setTimeout(() => setSaved(false), SAVED_MS);
    return () => window.clearTimeout(timer);
  }, [saved]);

  const save = async () => {
    if (!view?.canConfigure || saving) return;
    // Only an empty field clears the name. Anything typed is checked as typed, so a field of spaces
    // is an error to fix rather than a way to clear it.
    const invalid = draft === "" ? null : serverNameError(draft);
    if (invalid) { setFieldError(invalid); return; }
    const serverName = draft === "" ? null : normalizeServerName(draft);
    if (serverName === view.serverName) { setDraft(serverName ?? ""); setFieldError(null); return; }
    const started = ++generation.current;
    setSaving(true); setSaved(false); setFailure(null); setFieldError(null);
    try {
      const next = await api.setServerName({ serverName });
      if (generation.current !== started || currentApi.current !== api) return;
      setView(next);
      setDraft(next.serverName ?? "");
      setSaved(true);
    } catch (cause) {
      if (generation.current !== started || currentApi.current !== api) return;
      // The server's own sentence for a name it refused belongs under the field.
      if (cause instanceof ApiError && cause.status === 400 && cause.message.trim()) setFieldError(cause.message.trim());
      else setFailure({
        action: "save",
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
    onRetry: () => { if (failure.action === "save") void save(); else setRetry((value) => value + 1); },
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
        <details className="disclosure">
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
        busyLabel={loading ? "Loading…" : undefined}
        saved={saved}
        control={(
          <span className="field">
            <input
              className={readOnly ? "is-read-only" : undefined}
              // Held while a save is pending, so its answer can't replace a newer edit.
              readOnly={readOnly || saving}
              disabled={view === null}
              autoComplete="off"
              spellCheck={false}
              placeholder="Wollipog"
              value={draft}
              aria-labelledby={titleId}
              aria-describedby={fieldError ? errorId : descriptionId}
              aria-invalid={fieldError ? true : undefined}
              // An edit makes the last save's check stale; it stops speaking for what the field holds.
              onChange={(event) => { setDraft(event.currentTarget.value); setFieldError(null); setSaved(false); }}
              onBlur={() => void save()}
              onKeyDown={(event) => {
                if (event.key === "Enter") { event.preventDefault(); void save(); }
                if (event.key === "Escape" && view) { setDraft(view.serverName ?? ""); setFieldError(null); }
              }}
            />
          </span>
        )}
      />
    </SettingsGroup>
  );
}
