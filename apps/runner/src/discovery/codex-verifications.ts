import type { CodexAppServerCapabilities } from "@wollipog/protocol";
import { DISCOVERY_RECOVERY_DELAYS_MS } from "../discovery-recovery.js";
import { codexCheckFailed } from "./codex-app-server.js";

interface CodexCheck {
  version?: string;
  capability: CodexAppServerCapabilities;
}

interface Verification extends Required<CodexCheck> {
  identity: string;
  home: string;
  verifiedAt: number;
  /** Discovery passes in a row that got no answer since then. */
  unanswered: number;
}

/** What each Codex installation last proved. It stands in while a check gets no answer, for as many
 * passes in a row as there are automatic retries, whoever starts them. It holds only what the previous
 * pass verified or kept, so anything else a pass finds ends it. Sign-in, accounts and HOME admission are
 * never part of it: every pass and every launch checks those afresh. */
export class CodexVerifications {
  private previous = new Map<string, Verification>();
  private current = new Map<string, Verification>();

  beginPass(): void {
    this.previous = this.current;
    this.current = new Map();
  }

  /** `identity` is absent when a replaced file could go unnoticed. Then nothing is kept. */
  settle(installationId: string, check: CodexCheck & { identity?: string; home: string }, now = Date.now()): CodexCheck {
    const { version, capability, identity, home } = check;
    if (capability.status === "supported") {
      if (version && identity) this.current.set(installationId, { version, capability, identity, home, verifiedAt: now, unanswered: 0 });
      return { version, capability };
    }
    const kept = this.previous.get(installationId);
    if (!kept || !codexCheckFailed(capability) || kept.identity !== identity || kept.home !== home ||
        (version !== undefined && version !== kept.version) ||
        kept.unanswered >= DISCOVERY_RECOVERY_DELAYS_MS.length) return { version, capability };
    this.current.set(installationId, { ...kept, unanswered: kept.unanswered + 1 });
    return { version: kept.version,
      capability: { ...kept.capability, revalidation: { failure: capability.failure!, verifiedAt: kept.verifiedAt } } };
  }

  forget(installationId: string): void {
    this.current.delete(installationId);
  }
}
