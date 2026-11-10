import { normalizeManagedProfileDirectoryDiagnostic, PROVIDER_LOGIN_START_FAILURE, PROVIDER_LOGIN_START_UNCERTAIN,
  safeProviderLoginStartError, type ManagedProfileDirectoryDiagnostic } from "@wollipog/protocol";
import { ManagedProfileDirectoryError } from "./provider-profile-home.js";

/** Only the genuine class supplies observations, rebuilt as fixed fields and checked by the shared
 * normalizer, which refuses unknown or inconsistent variants. Do not call exception toJSON or
 * follow causes. `failureReason` is carried only with `may_have_changed`. */
export function providerLoginStartFailure(error: unknown): { error: string; directoryDiagnostic?: ManagedProfileDirectoryDiagnostic } {
  if (error instanceof ManagedProfileDirectoryError) {
    const uncertain = error.reason === "may_have_changed";
    const base = { code: "managed_profile_directory", component: error.component, reason: error.reason };
    // The control plane keeps uncertainty guidance only with a diagnostic, so an inconsistent
    // optional failureReason is dropped rather than losing the may_have_changed diagnostic.
    const directoryDiagnostic = (uncertain && error.failureReason !== undefined
      ? normalizeManagedProfileDirectoryDiagnostic({ ...base, failureReason: error.failureReason }) : undefined)
      ?? normalizeManagedProfileDirectoryDiagnostic(base);
    // An unrecognized variant stays generic, but uncertainty guidance is never downgraded.
    if (!directoryDiagnostic) return { error: uncertain ? PROVIDER_LOGIN_START_UNCERTAIN : PROVIDER_LOGIN_START_FAILURE };
    return { error: uncertain ? PROVIDER_LOGIN_START_UNCERTAIN : PROVIDER_LOGIN_START_FAILURE, directoryDiagnostic };
  }
  return { error: safeProviderLoginStartError(error instanceof Error ? error.message : undefined) };
}
