import { createContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useApi } from "../api-context.js";
import type { ApiClient } from "../api.js";
import { ViewerIdentityContext, viewerIdentity, type ViewerIdentity } from "../resolver-identity.js";
import { isPersonalOrganizationAdmin } from "../provider-profile-access.js";
import { useStoreSelector } from "../store.js";
import { forgetViewerIdentity, readViewerIdentity } from "../viewer-identity-read.js";

export const MachineAdminContext = createContext(false);

/**
 * Who is viewing, for every transcript surface: a shared session names who answered or decided
 * rather than saying "you" to everyone (#2527). Reloaded on each connect, and in place whenever the
 * control plane reports a member directory change (#2606): a member added or renamed, or another
 * member's access changed. A change to this viewer's own access closes the socket instead. A
 * reconnect may carry different credentials on the same client, so the previous viewer is dropped
 * whenever the connection leaves online: until the identity loads, or if it cannot, resolver wording
 * stays neutral. A directory refresh keeps the current viewer until the new one arrives.
 *
 * The read is shared with session surfaces that need the viewer's account or role (#5222): one
 * request per connect or directory change serves all of them.
 */
export function ViewerIdentityProvider({ children }: { children: ReactNode }) {
  const api = useApi();
  const conn = useStoreSelector((s) => s.conn);
  const directoryRevision = useStoreSelector((s) => s.identityDirectoryRevision);
  const [loaded, setLoaded] = useState<{ api: ApiClient; viewer: ViewerIdentity; admin: boolean } | null>(null);
  const readDirectoryRef = useRef<{ api: ApiClient; revision: number } | null>(null);
  useEffect(() => {
    if (conn !== "online") {
      forgetViewerIdentity(api);
      readDirectoryRef.current = null;
      setLoaded(null);
      return;
    }
    // The shared read was dropped when the connection left online, so one already present was
    // started on this connection, by a surface that mounted in this same commit. Only a directory
    // change on this connection needs a new answer.
    const previous = readDirectoryRef.current;
    const fresh = previous?.api === api && previous.revision !== directoryRevision;
    readDirectoryRef.current = { api, revision: directoryRevision };
    let cancelled = false;
    void readViewerIdentity(api, { fresh }).then((identity) => {
      if (!cancelled) setLoaded({ api, viewer: viewerIdentity(identity), admin: isPersonalOrganizationAdmin(identity.context) });
    }).catch(() => {
      // Keep what is shown: neutral wording after a connect, the last directory after a refresh.
      // The next connect or directory change retries.
    });
    return () => { cancelled = true; };
  }, [api, conn, directoryRevision]);
  const viewer = conn === "online" && loaded?.api === api ? loaded.viewer : null;
  return (
    <ViewerIdentityContext.Provider value={viewer}>
      <MachineAdminContext.Provider value={viewer !== null && loaded?.admin === true}>{children}</MachineAdminContext.Provider>
    </ViewerIdentityContext.Provider>
  );
}
