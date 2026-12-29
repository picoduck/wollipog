import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ViewerIdentityContext } from "./resolver-identity.js";
import { useInstanceScope } from "./instance-scope.js";
import type { UpdateResult } from "./coordinated-updates.js";
import type { BuildCheck } from "./update-inventory.js";
import type { DesktopUpdateSetting } from "./desktop-updates.js";
import { useInstances } from "./instances-context.js";
import { WORK_IN_FLIGHT } from "./desktop-close-guard.js";
import { MachineAdminContext } from "./components/ViewerIdentityProvider.js";
import { sessionsEqualIgnoringStreaming, useStoreSelector } from "./store.js";
// Defer Machine presentation and provider-specific compatibility rules out of the Inbox entry.
const loadInventory = () => import("./update-inventory.js");

export type UpdateInventory = ReturnType<typeof useInventorySnapshot>;
interface RunnerChecks {
  connection: object;
  request: object;
  keys: Set<string>;
  reports?: Map<string, BuildCheck>;
}

/** The shell outlives the Updates page. A changed viewer, lost connection or
 * instance switch invalidates any work not yet dispatched. */
export function useUpdateInventory(desktop: DesktopUpdateSetting) {
  const scope = useInstanceScope();
  const viewer = useContext(ViewerIdentityContext);
  const connected = useStoreSelector(s => s.conn === "online" && s.snapshotLoaded);
  const owner = viewer && connected ? viewer.userId : null;
  const connection = useMemo(() => ({ current: true }), [owner, scope]);
  const [checks, setChecks] = useState<RunnerChecks>();
  const snapshot = useInventorySnapshot(desktop, connected, checks?.connection === connection ? checks.reports : undefined);
  const live = useRef<UpdateInventory | null>(null);
  const [running, setRunning] = useState<{ owner: string; rows: UpdateResult[] } | null>(null);
  useLayoutEffect(() => {
    live.current = owner ? snapshot : null;
    return () => { live.current = null; };
  });
  // A reconnect, even by the same user, needs a fresh review.
  useLayoutEffect(() => {
    connection.current = true;
    return () => { connection.current = false; };
  }, [connection]);
  // Only explicit checks and plan preparation resolve SSH releases. Prune even
  // in-flight lookups when permission, eligibility or the installation changes.
  const buildKeys = useMemo(() => new Set(snapshot.machines.flatMap(group => group.buildKey ? [group.buildKey] : [])),
    [snapshot.machines]);
  useLayoutEffect(() => {
    if (!checks) return;
    if (checks.connection !== connection) { setChecks(undefined); return; }
    if ([...checks.keys].every(key => buildKeys.has(key))) return;
    const keys = new Set([...checks.keys].filter(key => buildKeys.has(key)));
    setChecks({ ...checks, keys, reports: new Map([...(checks.reports ?? [])].filter(([key]) => keys.has(key))) });
  }, [buildKeys, checks, connection]);
  function beginBuildCheck() {
    const request = {};
    setChecks({ request, connection, keys: buildKeys, reports: checks?.connection === connection ? checks.reports : undefined });
    return (reports: Map<string, BuildCheck>) => {
      setChecks(previous => previous?.request === request
        ? { ...previous, reports: new Map([...reports].filter(([key]) => previous.keys.has(key))) } : previous);
    };
  }
  return { ...snapshot, beginBuildCheck, batch: { scope, owner, running, setRunning, connection,
    read: () => connection.current ? live.current : null } };
}

export type ShellInventory = ReturnType<typeof useUpdateInventory>;

function useInventorySnapshot(desktop: DesktopUpdateSetting, connected: boolean, checks?: ReadonlyMap<string, BuildCheck>) {
  const admin = useContext(MachineAdminContext);
  const { activeProfile } = useInstances();
  const local = desktop.desktop && activeProfile.kind === "local";
  const [inventory, setInventory] = useState<Awaited<ReturnType<typeof loadInventory>>>();
  const [unavailable, setUnavailable] = useState(false);
  const [bundled, setBundled] = useState<string | null>(null);
  const runners = useStoreSelector(s => s.runners);
  const boxes = useStoreSelector(s => s.boxes);
  const sessions = useStoreSelector(s => s.sessions, sessionsEqualIgnoringStreaming);
  const needed = local || runners.size + boxes.size > 0;
  useEffect(() => {
    if (!needed || inventory || unavailable) return;
    let disposed = false;
    void loadInventory().then(module => { if (!disposed) setInventory(module); })
      .catch(() => { if (!disposed) setUnavailable(true); });
    return () => { disposed = true; };
  }, [needed, inventory, unavailable, connected]);
  useEffect(() => {
    if (!local || !inventory) return;
    let disposed = false;
    void inventory.readLocalRunnerStatus().then(status => {
      if (!disposed) setBundled(status?.available ? status.runnerId : null);
    }).catch(() => { if (!disposed) setBundled(null); });
    return () => { disposed = true; };
  }, [local, runners.size, inventory]);
  const machines = useMemo(() => {
    if (!inventory) return [];
    // Parked and resident conversations are both idle. Capacity reports count resident processes
    // even when the viewer can't see their sessions. Older runners may omit that signal entirely.
    const working = new Set<string>();
    const idle = new Set<string>();
    for (const session of sessions.values()) {
      if (WORK_IN_FLIGHT[session.status] || session.pendingApproval) working.add(session.runnerId);
      if (session.status === "idle") idle.add(session.runnerId);
    }
    return inventory.machineListEntries(runners, boxes.values()).map(machine => {
      const capacity = machine.runner?.capacity;
      const resident = capacity?.dimensions?.residentProcessUnits.used ?? capacity?.usedUnits;
      const active = working.has(machine.runnerId) || (resident === undefined ? idle.has(machine.runnerId) : resident > 0);
      return inventory.machineUpdates(machine, connected, active, local && machine.runnerId === bundled, admin, checks,
        idle.has(machine.runnerId) || (capacity?.dimensions?.parkedSessions ?? 0) > 0);
    });
  }, [runners, boxes, sessions, connected, bundled, local, admin, inventory, checks]);
  // The shell owns its local server and runner. Neither gets a second vote in the count.
  const desktopAvailable = desktop.desktop && desktop.status?.checksAllowed &&
    desktop.status.lastCheck?.state === "available" && !desktop.installing && desktop.failure?.action !== "check";
  const count = machines.reduce((sum, { runnerEntry, harnesses }) =>
    sum + Number(!!runnerEntry.actionable) + harnesses.filter(item => item.actionable).length, desktopAvailable ? 1 : 0);
  return { machines, count, desktop, local, connected, loading: needed && !inventory && !unavailable, unavailable: needed && unavailable,
    retry: () => setUnavailable(false) };
}
