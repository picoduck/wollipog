import React, { useEffect, useRef, useState } from "react";
import type { PromptSuggestionSettingsView } from "@wollipog/protocol";
import { ApiError } from "../api.js";
import { useApi } from "../api-context.js";
import { useInstanceScope } from "../instance-scope.js";
import { promptSuggestionAgents } from "../prompt-suggestion-agents.js";
import { SAVED_MS, SettingsGroup, SwitchRow, type RowFailure } from "./ui/SettingsRows.js";

const TITLE = "Suggested Follow-Ups";

/** The disabled reason for a server that predates the setting. */
export const PROMPT_SUGGESTIONS_UNSUPPORTED = "Update Wollipog to change this setting.";

/** A request that never reached Wollipog: a browser's own words for a failed fetch say nothing useful. */
const UNREACHABLE = "Couldn't reach Wollipog. Check the connection, then try again.";

const AGENT_LIST = new Intl.ListFormat("en-GB", { type: "conjunction" });

/** The row's sentence, naming the agents that make suggestions once there is one. */
export function promptSuggestionDescription(agents: readonly string[]): string {
  const works = agents.length > 0 ? ` Works with ${AGENT_LIST.format(agents)}.` : "";
  return "When an agent finishes, shows a message you might send next in the empty message box. " +
    `It is never sent for you. Uses a little extra model usage.${works}`;
}

type Action = "load" | "save";
type Failure = { unsupported: true } | { unsupported: false; action: Action; message: string; detail?: string };

function failure(cause: unknown, action: Action): Failure {
  if (cause instanceof ApiError && (cause.status === 404 || cause.status === 405 || cause.status === 501)) {
    return { unsupported: true };
  }
  if (!(cause instanceof ApiError)) return { unsupported: false, action, message: UNREACHABLE };
  const detail = cause.message.trim() || undefined;
  return {
    unsupported: false,
    action,
    message: action === "load" ? `Couldn't load ${TITLE}. Try again.` : `${TITLE} wasn't saved.`,
    ...(detail ? { detail } : {}),
  };
}

/** Settings › Behavior › Composer (#5537): the person's own switch, which saves at once. */
export function PromptSuggestionSettings({ agents = promptSuggestionAgents }: { agents?: readonly string[] }) {
  const instanceScope = useInstanceScope();
  return <PromptSuggestionSettingsEditor key={instanceScope} agents={agents} />;
}

function PromptSuggestionSettingsEditor({ agents }: { agents: readonly string[] }) {
  const api = useApi();
  /** The newest request: an answer to an older one, or to another connection's, changes nothing. */
  const generation = useRef(0);
  const [settings, setSettings] = useState<PromptSuggestionSettingsView | null>(null);
  const [busy, setBusy] = useState<Action | null>("load");
  const [error, setError] = useState<Failure | null>(null);
  const [saved, setSaved] = useState(false);
  const [retry, setRetry] = useState(0);

  const run = async (action: Action, request: () => Promise<PromptSuggestionSettingsView>) => {
    const started = ++generation.current;
    setBusy(action);
    setError(null);
    setSaved(false);
    try {
      const next = await request();
      if (generation.current !== started) return;
      setSettings(next);
      setSaved(action === "save");
    } catch (cause) {
      if (generation.current === started) setError(failure(cause, action));
    }
    if (generation.current === started) setBusy(null);
  };

  useEffect(() => {
    setSettings(null);
    void run("load", () => api.promptSuggestionSettings());
    return () => { generation.current++; };
  }, [api, retry]);

  useEffect(() => {
    if (!saved) return;
    const timer = window.setTimeout(() => setSaved(false), SAVED_MS);
    return () => window.clearTimeout(timer);
  }, [saved]);

  const toggle = () => {
    if (!settings || busy) return;
    const enabled = !settings.enabled;
    void run("save", () => api.updatePromptSuggestionSettings({ enabled }));
  };

  const unsupported = error?.unsupported === true;
  const rowFailure = (action: Action, onRetry: () => void): RowFailure | null =>
    error && !error.unsupported && error.action === action
      ? { message: error.message, ...(error.detail ? { detail: error.detail } : {}), onRetry }
      : null;
  return (
    <SettingsGroup
      title="Composer"
      scope="Your Account"
      // A failed read is the group's: the switch has no value to show. A failed change is the row's.
      failure={rowFailure("load", () => setRetry((value) => value + 1))}
      foot={<p>Turning this on reaches a running Claude Code session the next time its process starts.</p>}
    >
      <SwitchRow
        title={TITLE}
        description={promptSuggestionDescription(agents)}
        checked={settings?.enabled ?? true}
        disabled={!settings}
        disabledReason={unsupported ? PROMPT_SUGGESTIONS_UNSUPPORTED : undefined}
        busy={busy !== null}
        busyLabel={busy === "load" ? "Loading your choice…" : undefined}
        saved={saved}
        failure={rowFailure("save", toggle)}
        onClick={toggle}
      />
    </SettingsGroup>
  );
}
