import { useCallback, useEffect, useRef, useState } from "react";
import { useApi } from "../api-context.js";
import type { ApiClient } from "../api.js";
import { scheduleIdleWork } from "../deferred-load.js";
import { useOptionalStoreSelector } from "../store.js";
import { startVisiblePolling } from "../visible-polling.js";
import { Modal } from "./common.js";

type Report = Awaited<ReturnType<ApiClient["campaignClosureReports"]>>["reports"][number];
const CLOSURE_REPORTS_POLL_MS = 30_000;
const labels: Record<string, string> = {
  landed: "Unapproved Issue Closures",
  unverified: "Merge Could Not Be Verified",
  not_dequeued: "Merge Could Not Be Dequeued",
};

/** Human-only receipts remain readable after acknowledgement and never restart a root. */
export function CampaignClosureReports() {
  const api = useApi();
  const conn = useOptionalStoreSelector((state) => state.conn);
  const snapshotLoaded = useOptionalStoreSelector((state) => state.snapshotLoaded);
  const ready = (snapshotLoaded ?? true) && (conn === undefined || conn === "online");
  const [reports, setReports] = useState<Report[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const ackVersion = useRef(0);
  const issuedSeq = useRef(0);
  const appliedSeq = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  useEffect(() => {
    if (!ready) return;
    let active = true;
    let inFlight = false;
    let stopPolling: (() => void) | null = null;
    const read = async () => {
      if (inFlight) return;
      inFlight = true;
      const ackAtStart = ackVersion.current;
      const seq = ++issuedSeq.current;
      try {
        const result = await api.campaignClosureReports();
        if (active && ackAtStart === ackVersion.current && seq > appliedSeq.current) {
          appliedSeq.current = seq;
          setReports(result.reports);
        }
      } catch { /* Older servers have no report route; keep the session Inbox usable. */ }
      finally { inFlight = false; }
    };
    const cancelIdle = scheduleIdleWork(() => {
      if (!active) return;
      stopPolling = startVisiblePolling(() => { void read(); }, CLOSURE_REPORTS_POLL_MS);
    });
    return () => {
      active = false;
      cancelIdle();
      stopPolling?.();
    };
  }, [api, ready]);
  const acknowledge = useCallback(async (report: Report) => {
    const ackAtStart = ++ackVersion.current;
    setBusy(report.occurrenceId); setError("");
    try {
      await api.acknowledgeCampaignClosureReport(report.occurrenceId, report.kind);
      const seq = ++issuedSeq.current;
      const result = await api.campaignClosureReports();
      if (mountedRef.current && ackAtStart === ackVersion.current && seq > appliedSeq.current) {
        appliedSeq.current = seq;
        setReports(result.reports);
      }
    } catch { if (mountedRef.current) setError("The report could not be acknowledged. Try again."); }
    finally { if (mountedRef.current) setBusy(null); }
  }, [api]);
  if (!reports.length) return null;
  const current = reports.find(report => report.occurrenceId + report.kind === selected);
  return <section aria-label="Campaign Reports">
    <h2>Campaign Reports</h2>
    {reports.map(report => <div key={report.occurrenceId + report.kind}>
      <button className="btn sm" aria-describedby={`closure-subject-${report.occurrenceId}-${report.kind}`}
        onClick={() => { setError(""); setSelected(report.occurrenceId + report.kind); }}>{labels[report.kind] ?? "Merge Report"}</button>
      {report.acknowledgedAt ? <span> Acknowledged</span> : <span> Needs Acknowledgement</span>}
      <p>{report.campaignTitle ?? report.campaignId}</p>
      <p id={`closure-subject-${report.occurrenceId}-${report.kind}`}>{report.repository && report.pullRequest ? `${report.repository} PR #${report.pullRequest}` : "Pull Request Unavailable"}
        {report.issues.length ? ` · ${report.issues.join(", ")}` : " · No Issues Identified"}</p>
    </div>)}
    {current && <Modal title={labels[current.kind] ?? "Merge Report"} onClose={() => setSelected(null)}
      footer={current.acknowledgedAt ? <p role="status">Acknowledged</p>
        : <button className="btn primary" disabled={busy !== null} onClick={() => void acknowledge(current)}>Acknowledge</button>}>
      <p>{current.question}</p>
      <pre className="campaign-closure-report-material">{current.material}</pre>
      <p>The campaign’s root has ended. Review these issues on the forge yourself; acknowledging this report takes no action on them.</p>
    {error && <p role="alert">{error}</p>}
    </Modal>}
  </section>;
}
