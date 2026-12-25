import React, { useEffect, useRef, useState } from "react";
import { DEFAULT_AGENT_QUESTION_PREFERENCE, type AgentQuestionPreference, type AgentQuestionSettingsView } from "@wollipog/protocol";
import { ApiError } from "../api.js";
import { useApi } from "../api-context.js";
import { useInstanceScope } from "../instance-scope.js";
import { ChevronRightIcon } from "./Icons.js";
import { SAVED_MS, SelectRow, SettingsGroup, type RowFailure } from "./ui/SettingsRows.js";

/** Labels only: the shared menu's description line is smaller than this row's text needs, so each
 * choice's sentence is the row description and the foot states what the choices add. */
export const AGENT_QUESTION_OPTIONS = [
  { value: "structured", label: "Structured Questions" },
  { value: "text", label: "Text Questions" },
  { value: "none", label: "No Guidance" },
] as const;

/** The chosen option's sentence, shown as the row's description. */
export const AGENT_QUESTION_DESCRIPTIONS: Record<AgentQuestionPreference, string> = {
  structured: "Adds instructions when a session starts telling agents to ask with their question tool, so you get a question card and a notification.",
  text: "Adds instructions when a session starts telling agents to ask in chat. Nothing alerts you that an answer is needed.",
  none: "Adds nothing. Agents follow only their own instruction files.",
};

/** Always visible under the row, before anyone changes the choice (#5197). */
export const AGENT_QUESTIONS_NOTICE = "Structured Questions and Text Questions add instructions to what Wollipog sends agents when a session starts or resumes. " +
  "With Text Questions, nothing alerts you when an agent is waiting for your answer. Changes apply at the next session launch or resume.";

/** The disabled reason for a server that predates the preference. */
export const AGENT_QUESTIONS_UNSUPPORTED = "Update Wollipog to change this setting.";

/** A request that never reached Wollipog: a browser's own words for a failed fetch say nothing useful. */
export const AGENT_QUESTIONS_UNREACHABLE = "Couldn't reach Wollipog. Check the connection, then try again.";

type Failure = { unsupported: true } | { unsupported: false; message: string; detail?: string };

function failure(cause: unknown, action: "load" | "save"): Failure {
  if (cause instanceof ApiError && (cause.status === 404 || cause.status === 405 || cause.status === 501)) {
    return { unsupported: true };
  }
  if (!(cause instanceof ApiError)) return { unsupported: false, message: AGENT_QUESTIONS_UNREACHABLE };
  const detail = cause.message.trim() || undefined;
  return {
    unsupported: false,
    message: action === "load" ? "Couldn't load Agent Questions. Try again." : "Agent Questions wasn't saved. Try again.",
    ...(detail ? { detail } : {}),
  };
}

export function AgentQuestionSettings() {
  const instanceScope = useInstanceScope();
  return <AgentQuestionSettingsEditor key={instanceScope} />;
}

/**
 * Settings › Behavior › Questions (#5197): one instant row, built like Artifact Uploads. The chosen
 * option's sentence is the row's description, including what Wollipog adds to the agent's
 * instructions, and the rest is under About Agent Questions.
 */
function AgentQuestionSettingsEditor() {
  const api = useApi();
  const currentApi = useRef(api);
  currentApi.current = api;
  const generation = useRef(0);
  const [settings, setSettings] = useState<AgentQuestionSettingsView | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<(Failure & { action: "load" | "save"; preference?: AgentQuestionPreference }) | null>(null);
  const [saved, setSaved] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const started = ++generation.current;
    setSettings(null);
    setLoading(true);
    setError(null);
    setSaved(false);
    setSaving(false);
    void api.agentQuestionSettings().then((next) => {
      if (generation.current === started && currentApi.current === api) setSettings(next);
    }).catch((cause: unknown) => {
      if (generation.current === started && currentApi.current === api) setError({ ...failure(cause, "load"), action: "load" });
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

  const save = async (preference: AgentQuestionPreference) => {
    if (!settings || saving || preference === settings.preference) return;
    const started = ++generation.current;
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      const next = await api.updateAgentQuestionSettings({ preference });
      if (generation.current === started && currentApi.current === api) {
        setSettings(next);
        setSaved(true);
      }
    } catch (cause) {
      if (generation.current === started && currentApi.current === api) {
        setError({ ...failure(cause, "save"), action: "save", preference });
      }
    } finally {
      if (generation.current === started && currentApi.current === api) setSaving(false);
    }
  };

  const unsupported = error?.unsupported === true;
  const groupFailure: RowFailure | null = error && !error.unsupported ? {
    message: error.message,
    ...(error.detail ? { detail: error.detail } : {}),
    onRetry: () => {
      if (error.action === "save" && error.preference) void save(error.preference);
      else setRetry((value) => value + 1);
    },
  } : null;
  const value = settings?.preference ?? DEFAULT_AGENT_QUESTION_PREFERENCE;
  return (
    <SettingsGroup
      title="Questions"
      scope="Your Account"
      failure={groupFailure}
      foot={(
        <>
          <p>{AGENT_QUESTIONS_NOTICE}</p>
          <details className="disclosure inline">
            <summary><ChevronRightIcon size={14} className="disclosure-chevron" />About Agent Questions</summary>
            <div className="disclosure-body">
              <p>Saved for your sessions on this instance. Live sessions keep their current instructions until they launch or resume.</p>
              <p>With Text Questions, a question creates no question card or notification, so nothing tells you that a response is needed.</p>
              <p>No Guidance adds nothing; agents follow only their own instruction files.</p>
              <p>Review sessions, Orchestrators and campaign sessions keep their own question rules.</p>
            </div>
          </details>
        </>
      )}
    >
      <SelectRow
        title="Agent Questions"
        description={settings ? AGENT_QUESTION_DESCRIPTIONS[value] : undefined}
        options={AGENT_QUESTION_OPTIONS}
        value={value}
        disabled={!settings || loading || saving || unsupported}
        disabledReason={unsupported ? AGENT_QUESTIONS_UNSUPPORTED : undefined}
        busy={loading || saving}
        busyLabel={loading ? "Loading your choice…" : undefined}
        saved={saved}
        onChange={(next) => { void save(next as AgentQuestionPreference); }}
      />
    </SettingsGroup>
  );
}
