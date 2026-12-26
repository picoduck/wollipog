import type { AgentDefinition, CodexAppServerCapabilities } from "@wollipog/protocol";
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

/** What one discovery pass proved about each Codex installation, on top of what the pass before it handed on.
 * That stands in while a check gets no answer, for as many passes in a row as there are automatic retries,
 * whoever starts them. Sign-in, accounts and HOME admission are never part of it: every pass and every launch
 * checks those afresh. */
export class CodexVerifications {
  readonly results = new Map<string, Verification>();
  constructor(private readonly previous: ReadonlyMap<string, Verification>) {}

  /** `identity` is absent when a replaced file could go unnoticed, or its HOME was refused. Then nothing is kept. */
  settle(installationId: string, check: CodexCheck & { identity?: string; home: string }, now = Date.now()): CodexCheck {
    const { version, capability, identity, home } = check;
    const kept = this.previous.get(installationId);
    if (capability.status === "supported") {
      if (version && identity) this.results.set(installationId, { version, capability, identity, home, verifiedAt: now, unanswered: 0 });
      return { version, capability };
    }
    if (!kept || !codexCheckFailed(capability) || kept.identity !== identity || kept.home !== home ||
        (version !== undefined && version !== kept.version) ||
        kept.unanswered >= DISCOVERY_RECOVERY_DELAYS_MS.length) return { version, capability };
    this.results.set(installationId, { ...kept, unanswered: kept.unanswered + 1 });
    return { version: kept.version,
      capability: { ...kept.capability, revalidation: { failure: capability.failure!, verifiedAt: kept.verifiedAt } } };
  }
}

/** Runs discovery passes one after another. This is the only place that hands results on: once the whole pass
 * has returned its final rows, and only for installations that every row shows as supported and not signed out.
 * So a pass that throws hands nothing on, and a check that outlives it changes nothing. */
export function withCodexVerifications<A extends unknown[]>(
  pass: (verifications: CodexVerifications, ...args: A) => Promise<readonly AgentDefinition[]>,
): (...args: A) => Promise<readonly AgentDefinition[]> {
  let confirmed = new Map<string, Verification>();
  return async (...args) => {
    const verifications = new CodexVerifications(confirmed);
    confirmed = new Map();
    const agents = await pass(verifications, ...args);
    confirmed = new Map([...verifications.results].filter(([id]) => {
      const rows = agents.filter((agent) => agent.driver === "codex-app-server" && agent.installation?.id === id);
      return rows.length > 0 && rows.every((row) => row.codexAppServer?.status === "supported" && row.authStatus !== "unauthenticated");
    }));
    return agents;
  };
}
