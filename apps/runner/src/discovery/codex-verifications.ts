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
 * passes in a row as there are automatic retries, whoever starts them. Anything else that a pass finds ends
 * it. Sign-in, accounts and HOME admission are never part of it: every pass and every launch checks those
 * afresh. */
export class CodexVerifications {
  readonly results = new Map<string, Verification>();
  pass?: CodexVerificationPass;

  beginPass(): CodexVerificationPass {
    return this.pass = new CodexVerificationPass(this);
  }
}

/** One discovery pass. If it fails, what it settled counts and the rest stays as it was. A check that
 * outlives it changes nothing once the next pass has begun. */
export class CodexVerificationPass {
  private readonly settled = new Set<string>();
  constructor(private readonly store: CodexVerifications) {}

  /** `identity` is absent when a replaced file could go unnoticed, or its HOME was refused. Then nothing is kept. */
  settle(installationId: string, check: CodexCheck & { identity?: string; home: string }, now = Date.now()): CodexCheck {
    const { version, capability, identity, home } = check;
    const kept = this.store.results.get(installationId);
    this.forget(installationId);
    if (capability.status === "supported") {
      if (version && identity) this.keep(installationId, { version, capability, identity, home, verifiedAt: now, unanswered: 0 });
      return { version, capability };
    }
    if (!kept || !codexCheckFailed(capability) || kept.identity !== identity || kept.home !== home ||
        (version !== undefined && version !== kept.version) ||
        kept.unanswered >= DISCOVERY_RECOVERY_DELAYS_MS.length) return { version, capability };
    this.keep(installationId, { ...kept, unanswered: kept.unanswered + 1 });
    return { version: kept.version,
      capability: { ...kept.capability, revalidation: { failure: capability.failure!, verifiedAt: kept.verifiedAt } } };
  }

  forget(installationId: string): void {
    this.settled.add(installationId);
    if (this.store.pass === this) this.store.results.delete(installationId);
  }

  /** Every installation was looked at, so one that was not settled is gone. */
  finish(): void {
    for (const id of this.store.results.keys()) if (!this.settled.has(id)) this.forget(id);
  }

  private keep(installationId: string, verification: Verification): void {
    if (this.store.pass === this) this.store.results.set(installationId, verification);
  }
}
