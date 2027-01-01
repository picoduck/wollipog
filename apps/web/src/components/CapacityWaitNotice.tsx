import React, { useState } from "react";
import { runnerSupportsProtocol, type RunnerView, type SessionView } from "@wollipog/protocol";
import { useApi } from "../api-context.js";
import { sessionCommandRefusal } from "../session-command-permissions.js";
import { Notice } from "./Notice.js";
import { BusyButton } from "./ui/BusyButton.js";
import { SESSION_NOTICE_RANK, type SessionNoticeContext, type SessionNoticeEntry } from "./SessionNoticeSlot.js";

export function capacityWaitNotice(
  session: Pick<SessionView, "id" | "status" | "archived" | "capacityWait" | "commandPermissions">,
  runner: Pick<RunnerView, "status" | "canManage" | "protocolVersion"> | null | undefined,
): SessionNoticeEntry | null {
  const wait = session.capacityWait;
  const waitId = wait?.waitId;
  if (!waitId || session.status !== "queued" || session.archived || !runner?.canManage ||
      runner.status !== "online" || !runnerSupportsProtocol(runner.protocolVersion, "sessionCapacityOverride") ||
      sessionCommandRefusal(session, "manageQueue") !== null) return null;
  const title = wait.kind === "active_turn_capacity" ? "Waiting for Turn Capacity" : "Waiting for Runner Capacity";
  return {
    key: `capacity-${waitId}`,
    title,
    severity: "info",
    rank: SESSION_NOTICE_RANK.capacityWait,
    render: (context) => <CapacityWaitNotice key={waitId} {...context} title={title}
      sessionId={session.id} waitId={waitId} />,
  };
}

function CapacityWaitNotice({ title, sessionId, waitId, trailing }: SessionNoticeContext & {
  title: string;
  sessionId: string;
  waitId: string;
}) {
  const api = useApi();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function runNow() {
    setBusy(true);
    setError(undefined);
    try {
      await api.runSessionNow(sessionId, waitId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn’t start this session. Try again.");
      setBusy(false);
    }
  }
  return (
    <Notice tone={error ? "warning" : "info"} title={title} trailing={trailing} role={error ? "alert" : "status"}
      actions={<BusyButton className="btn sm" busy={busy} progress="Starting the session…" onClick={() => void runNow()}>
        Run Now
      </BusyButton>}>
      <p>{error ?? "Run this session over capacity once without changing the machine’s limits."}</p>
    </Notice>
  );
}
