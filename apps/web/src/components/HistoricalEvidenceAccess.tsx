import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { HistoricalEvidenceChoice, HistoricalEvidenceEntry, HistoricalEvidencePreview } from "@wollipog/protocol";
import { useApi } from "../api-context.js";
import { useOptionalStoreSelector } from "../store.js";
import { startVisiblePolling } from "../visible-polling.js";
import { Modal } from "./common.js";
import { Select } from "./ui/ChoiceControls.js";
import { useRemovedFocus } from "./useRemovedFocus.js";

const outcomes: Record<HistoricalEvidenceChoice, string> = {
  once: "Allowed one read. The session can resume its request.",
  session: "Access granted for this selection until the session ends or the permission expires.",
  deny: "Request denied. This session cannot ask for the same selection again.",
  revoke: "Access revoked. Future reads need a new permission.",
  never: "Historical evidence reads and requests are blocked for this session.",
};

function Selection({ preview }: { preview: HistoricalEvidencePreview }) {
  const { requesterId, request: { target, image }, scope, purpose, state, expiresAt, sessionExpiresAt } = preview;
  const source = target.kind === "session" ? target.sessionId :
    `${target.repository} · ${target.kind === "issue" ? "Issue" : "Pull Request"} #${target.number}`;
  return <>
    <p><strong>{image ? "Selected Screenshot" : "Verification Summary"}</strong>
      {image ? " · Sends one image to the recipient below." : " · Decision history and file integrity only. No images."}</p>
    <dl>
      <dt>Requester</dt><dd><bdi>{requesterId}</bdi></dd>
      {scope?.campaignId && <><dt>Campaign</dt><dd>{scope.campaignId}</dd></>}
      <dt>Purpose</dt><dd><bdi>{purpose}</bdi></dd>
      <dt>Source</dt><dd><bdi>{source}</bdi></dd>
      {scope && <>
        <dt>Recipient</dt><dd>{scope.driver === "claude-code" ? "Anthropic" : "OpenAI"} · <bdi>{scope.model}</bdi> · <bdi>{scope.runnerId}</bdi></dd>
        <dt>Audience</dt><dd>{scope.audience}</dd>
      </>}
      {state !== "pending" && <><dt>Access</dt><dd>{state === "once" ? "Allow Once" : "Allow for This Session"}</dd></>}
      <dt>{state === "pending" ? "Once Expires" : "Expires"}</dt><dd>{new Date(expiresAt).toLocaleString()}</dd>
      {state === "pending" && <><dt>Session Limit</dt><dd>{new Date(sessionExpiresAt).toLocaleString()} or session end, whichever comes first.</dd></>}
    </dl>
    {!scope ? <p role="alert">This selection or recipient is unavailable or changed. Access cannot be granted.</p> : <>
      {scope.ambiguous && <p>Some records have ambiguous links and are excluded.</p>}
      {!scope.records.length ? <p>No matching records. Only the missing result can be shared.</p> :
        <details open={!!image}>
          <summary>Requested Records ({scope.records.length})</summary>
          {scope.records.map(record => <section key={record.occurrenceId} className="history-access-record">
            <strong><bdi>{record.sourceSessionId}</bdi> {record.archived && "· Archived"}</strong>
            <div>Decision <bdi>{record.occurrenceId}</bdi></div>
            {record.evidence.map(item => <div key={item.evidenceId} className="history-access-record">
              <bdi>{item.evidenceId}</bdi> · <bdi>{item.artifactId ?? "External"}</bdi> · {item.mediaType}
              <div>SHA-256 <bdi>{item.sha256}</bdi></div>
            </div>)}
          </section>)}
        </details>}
    </>}
    <p>Never Allow revokes all historical evidence access and blocks further requests from this session.</p>
  </>;
}

/** Like campaign reports, only the owner's Inbox loads these, never the shared session feed.
 * A poll must not switch the card under a person's pointer. Pin the open preview until close. */
export function HistoricalEvidenceAccess({ onFocusLost }: { onFocusLost: () => void }) {
  const api = useApi();
  const online = useOptionalStoreSelector(s => s.conn === "online" && s.snapshotLoaded) ?? true;
  const [entries, setEntries] = useState<HistoricalEvidenceEntry[]>([]);
  const [selected, setSelected] = useState<string>();
  const [preview, setPreview] = useState<HistoricalEvidencePreview>();
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const removedFocus = useRemovedFocus(opener);
  useLayoutEffect(() => {
    if (removedFocus()) onFocusLost();
  });
  useEffect(() => {
    if (!online || selected) return;
    let active = true, loading = false;
    const stop = startVisiblePolling(async () => {
      if (loading) return;
      loading = true;
      try {
        const result = await api.historicalAccessInbox();
        if (active && Array.isArray(result.entries)) setEntries(result.entries);
      } catch { /* Older control planes have no Inbox for these permissions. */ }
      finally { loading = false; }
    }, 10_000);
    return () => { active = false; stop(); };
  }, [online, api, selected]);
  useEffect(() => {
    if (!selected) return;
    let active = true;
    void api.historicalAccessPreview(selected).then(result => {
      if (!active) return;
      if (result.id === selected) setPreview(result);
      else setError("Request unavailable. Close and reopen to refresh.");
    }).catch(() => { if (active) setError("Request unavailable. Close and reopen to refresh."); });
    return () => { active = false; };
  }, [selected, api]);
  function open(id?: string) {
    setPreview(undefined);
    setMessage("");
    setError("");
    setSelected(id);
  }
  async function decide(choice: HistoricalEvidenceChoice) {
    if (!preview || busy) return;
    setBusy(true);
    try {
      await api.decideHistoricalAccess(preview.id, preview.decisionDigest, choice);
      setMessage(outcomes[choice]);
    } catch {
      setError("Could not confirm this decision. Close and reopen to check the current request.");
    } finally { setBusy(false); }
  }
  if (!entries.length) return null;
  const pending = entries.filter(entry => entry.state === "pending").length;
  const active = preview && preview.state !== "pending";
  const action = (choice: HistoricalEvidenceChoice, label: string) =>
    <button className="btn" disabled={busy || !online} onClick={() => void decide(choice)}>{label}</button>;
  return <>
    <button className="btn history-access-open" ref={opener} onClick={() => open(entries[0]!.id)}>
      Historical Evidence <span>{pending ? `${pending} Pending` : `${entries.length} Active`}</span>
    </button>
    {selected && <Modal title="Historical Evidence" className="history-access" returnFocusRef={opener}
      onClose={() => { if (!busy) open(); }} phoneSheet={message || error ? "fit" : "full"}
      footer={message || error ? <button className="btn" onClick={() => open()}>Done</button> :
        preview && <div className="history-access-actions">
          {active ? action("revoke", "Revoke Access") : action("deny", "Deny")}
          {action("never", "Never Allow")}
          {!active && preview.scope && <>
            {action("once", "Allow Once")}
            {action("session", "Allow for This Session")}
          </>}
        </div>}>
      {message ? <p role="status">{message}</p> : error ? <p role="alert">{error}</p> : <>
        {entries.length > 1 && <Select label="Evidence Request" disabled={busy} value={selected} onChange={open}
          options={entries.map((entry, index) => ({
            value: entry.id, label: `${index + 1} of ${entries.length} · ${entry.state === "pending" ? "Pending" : "Active"}`,
          }))} />}
        {!online && <p role="alert">Reconnect to review this request.</p>}
        {preview ? <Selection key={selected} preview={preview} /> : <p role="status">Loading request…</p>}
      </>}
    </Modal>}
  </>;
}
