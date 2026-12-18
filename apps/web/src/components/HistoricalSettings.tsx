import { useEffect, useRef, useState } from "react";
import {
  parseHistoricalPolicy, type HistoricalPolicy, type HistoricalSettings, type HistoricalSubject,
} from "@wollipog/protocol";
import { useApi } from "../api-context.js";
import { Modal } from "./common.js";
import { BusyButton } from "./ui/BusyButton.js";
import { Select } from "./ui/ChoiceControls.js";

const labels = { ask: "Ask Every Time", allow: "Allow Within Scope", never: "Never Allow" };
const initial = { mode: "allow", projectId: null, repository: "", evidence: "screenshots",
  archived: false, children: false, requests: true } as const;
type Scope = Extract<HistoricalPolicy, { mode: "allow" }>;
type Project = { id: string; name: string };

function useVisibleProjects() {
  const api = useApi();
  const [projects, setProjects] = useState<Project[]>([]);
  useEffect(() => {
    let active = true;
    void api.projects?.().then(result => { if (active) setProjects(result.projects); }).catch(() => {});
    return () => { active = false; };
  }, [api]);
  return projects;
}

function description(policy: HistoricalPolicy, projects: Project[]) {
  if (policy.mode !== "allow") return labels[policy.mode];
  const name = projects.find(p => p.id === policy.projectId)?.name;
  const project = name ? <><bdi>{name}</bdi> ({policy.projectId})</> : policy.projectId ?? "No Project";
  return <>{policy.repository} · {project} · {[
      policy.evidence === "all" ? "All UI Evidence" : "Screenshots",
      policy.archived ? "Includes Archives" : "Active Sources Only",
      policy.children ? "Includes Matching Direct Children" : "No Children",
      policy.requests ? "Requests Allowed" : "No Requests"].join(" · ")}</>;
}

/** One run's snapshot is history, even after the schedule or its recipient changes. */
export function HistoricalRunScope({ id }: { id: string }) {
  const api = useApi();
  const projects = useVisibleProjects();
  const [view, setView] = useState<HistoricalSettings>();
  useEffect(() => {
    let active = true;
    void api.historicalSettings?.("session", id).then(value => { if (active) setView(value); }).catch(() => {});
    return () => { active = false; };
  }, [api, id]);
  return <div className="history-run"><dt>Historical Evidence Access</dt>
    <dd>{view ? <>Scheduled scope · {description(view.scheduled ?? { mode: "ask" }, projects)}.
      {view.scheduledRecipient && <> {view.scheduledRecipient.driver === "claude-code" ? "Anthropic" : "OpenAI"} · <bdi>{view.scheduledRecipient.model}</bdi> · <bdi>{view.scheduledRecipient.runnerId}</bdi>.</>}
      {" "}Current access · {description(view.effective, projects)}.</>
      : "Scope unavailable."}</dd></div>;
}

export function HistoricalSettingsButton({ kind, id }: { kind: HistoricalSubject; id: string }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  return <>
    <button className="btn history-access-open" type="button" ref={button} onClick={() => setOpen(true)}>
      Historical Evidence Access…
    </button>
    {open && <HistoricalEditor key={id} kind={kind} id={id} opener={button} onClose={() => setOpen(false)} />}
  </>;
}

function HistoricalEditor({ kind, id, opener, onClose }: {
  kind: HistoricalSubject; id: string; opener: { current: HTMLButtonElement | null }; onClose: () => void;
}) {
  const api = useApi();
  const [view, setView] = useState<HistoricalSettings>();
  const projects = useVisibleProjects();
  const [mode, setMode] = useState<HistoricalPolicy["mode"]>("ask");
  const [scope, setScope] = useState<Scope>(initial);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [pending, setPending] = useState<"save" | "revoke" | null>(null);
  const busy = pending !== null;
  const schedule = kind === "automation";
  useEffect(() => {
    let active = true;
    void api.historicalSettings(kind, id).then(result => {
      if (!active) return;
      setView(result);
      setMode(result.policy.mode);
      if (result.policy.mode === "allow") setScope(result.policy);
    }).catch(() => { if (active) setError("Settings unavailable. Only the owner can manage access on a supported control plane."); });
    return () => { active = false; };
  }, [api, kind, id]);
  const policy = parseHistoricalPolicy(mode === "allow" ? scope : { mode });
  const to = view?.recipient;
  const invalid = !policy || (mode === "allow" && (!to || (scope.projectId !== null &&
    !projects.some(p => p.id === scope.projectId))));
  async function save(value: HistoricalPolicy, action: "save" | "revoke") {
    if (!view || busy) return;
    setPending(action);
    try {
      const response = await api.historicalSettings(kind, id, { digest: view.digest, policy: value });
      setView(response);
      setSaved(true);
    } catch {
      setError("Could not confirm the change. Reopen settings and check the current scope and recipient.");
    } finally { setPending(null); }
  }
  function choice(label: string, key: "archived" | "children" | "requests", yes: string, no: string) {
    return <div className="field"><strong>{label}</strong>
      <Select label={label} value={scope[key] ? "yes" : "no"} disabled={busy}
        options={[{ value: "no", label: no }, { value: "yes", label: yes }]}
        onChange={v => setScope({ ...scope, [key]: v === "yes" })} />
    </div>;
  }
  const done = error || saved || view?.blocked;
  return <Modal title="Historical Evidence Access" className="history-access history-settings" phoneSheet={done ? "fit" : "full"}
    returnFocusRef={opener} onClose={() => { if (!busy) onClose(); }}
    footer={done ? <button type="button" className="btn" onClick={onClose}>Done</button> :
      view && <div className="history-access-actions">
        <button type="button" className="btn" disabled={busy} onClick={onClose}>Cancel</button>
        <BusyButton className="btn primary" busy={pending === "save"} progress="Saving access…"
          disabled={invalid || pending === "revoke"}
          onClick={() => { if (policy) void save(policy, "save"); }}>Save Access</BusyButton>
      </div>}>
    {error ? <p role="alert">{error}</p> : !view ? <p role="status">Loading settings…</p> :
      saved ? <p role="status">Access saved. {description(view.effective, projects)}.</p> :
      view.blocked ? <p role="status">Historical evidence is blocked for this session. These settings cannot override that decision.</p> : <>
        <p><strong>{schedule ? "Next Scheduled Run" : "Current Access"}</strong> · {description(view.effective, projects)}</p>
        {view.inherited && <p>This session inherited access. Saving here replaces it for this session.</p>}
        {view.policy.mode === "allow" && view.effective.mode !== "allow" &&
          <p role="alert">The saved scope is inactive. Review the current recipient before saving again.</p>}
        <div className="field"><strong>Access</strong>
          <Select label="Access" value={mode} disabled={busy} onChange={setMode}
            options={(["ask", "allow", "never"] as const).map(value => ({ value, label: labels[value] }))} />
        </div>
        {mode === "never" ? <p>Block historical evidence reads and owner requests.</p> :
          mode === "ask" ? <p>No standing access. Each new selection needs owner permission.</p> : <>
            <p>Verification only. Each image needs separate permission. The provider may retain shared data.</p>
            {to ? <p><strong>Recipient</strong> · {to.driver === "claude-code" ? "Anthropic" : "OpenAI"} · <bdi>{to.model}</bdi> · <bdi>{to.agentId}</bdi> · <bdi>{to.runnerId}</bdi> · <bdi>{to.audience}</bdi></p> :
              <p role="alert">Recipient unavailable. Use a supported online machine and a specific model.</p>}
            <div className="history-settings-grid">
              <div className="field"><strong>Source Project</strong>
                <Select label="Source Project" value={scope.projectId ?? ""} disabled={busy}
                  options={[{ value: "", label: "No Project" }, ...projects.map(p => ({ value: p.id, label: p.name, description: p.id }))]}
                  onChange={projectId => setScope({ ...scope, projectId: projectId || null })} />
              </div>
              <label className="field"><strong>Source Repository</strong>
                <input type="text" placeholder="owner/repository" maxLength={256} value={scope.repository} disabled={busy}
                  onChange={event => setScope({ ...scope, repository: event.target.value })} />
              </label>
              <div className="field"><strong>Evidence Type</strong>
                <Select label="Evidence Type" value={scope.evidence} disabled={busy}
                  options={[{ value: "screenshots", label: "Screenshots Only" }, { value: "all", label: "All UI Evidence" }]}
                  onChange={evidence => setScope({ ...scope, evidence })} />
              </div>
              {choice("Archived Sources", "archived", "Include Archives", "Exclude Archives")}
              {choice("Child Access", "children", "New Matching Direct Children", "No Children")}
              {choice("Separate Owner Requests", "requests", "Allow Requests", "Block Requests")}
            </div>
            {scope.repository && !policy && <p role="alert">Enter a repository such as owner/repository.</p>}
            {scope.children && <p>Only new direct children with the same recipient, account, audience and placement qualify.</p>}
          </>}
        {schedule && <p>Applies to future scheduled sessions on the primary target. Editing this schedule deactivates standing access.</p>}
        {view.policy.mode === "allow" && <BusyButton className="btn" busy={pending === "revoke"}
          progress="Revoking standing access…" disabled={pending === "save"}
          onClick={() => void save({ mode: "ask" }, "revoke")}>Revoke Standing Access</BusyButton>}
      </>}
  </Modal>;
}
