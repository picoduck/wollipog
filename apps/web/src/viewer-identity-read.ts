import type { IdentityAdministrationView } from "@wollipog/protocol";
import type { ApiClient } from "./api.js";

const reads = new WeakMap<ApiClient, Promise<IdentityAdministrationView>>();

/**
 * The viewer's identity for this client and connection, read once and shared (#5222). The viewer
 * provider reads it on each connect and directory change; a session surface that needs the account
 * or role adopts that read instead of issuing its own. A failed read is forgotten, so the next
 * caller retries it. `fresh` replaces the shared read, as a directory change requires.
 */
export function readViewerIdentity(api: ApiClient, options: { fresh?: boolean } = {}): Promise<IdentityAdministrationView> {
  const shared = options.fresh ? undefined : reads.get(api);
  if (shared) return shared;
  const read = api.getIdentity();
  reads.set(api, read);
  read.catch(() => { if (reads.get(api) === read) reads.delete(api); });
  return read;
}

/** Drop the shared read when the connection leaves online: the next connect may answer differently. */
export function forgetViewerIdentity(api: ApiClient): void {
  reads.delete(api);
}
