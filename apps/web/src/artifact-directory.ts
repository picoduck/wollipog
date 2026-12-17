import type { ArtifactPage, ArtifactView } from "@wollipog/protocol";
import { LruMap } from "./lru-map.js";

export type ArtifactResolution =
  | { state: "pending" }
  | { state: "resolved"; artifact: ArtifactView }
  | { state: "missing" };

const PENDING: ArtifactResolution = Object.freeze({ state: "pending" });
const MISSING: ArtifactResolution = Object.freeze({ state: "missing" });

/**
 * What one session's artifact ids name, for references in its transcript (#3970). It knows the
 * artifacts the transcript attached, and asks the session's artifact list (metadata only, under
 * the session's own access check) for any other id it is asked about, page by page until every
 * asked id is found or the list ends. It never fetches an artifact's bytes. An id the list does not
 * carry (another session's, a deleted one, or none) is missing and stays plain text; a failed list
 * read counts as missing too, so a reply never shows an error for an id it merely mentions.
 */
export class SessionArtifactDirectory {
  // One cache for hits and misses so evicting metadata also releases its stable resolution.
  private readonly known = new LruMap<string, ArtifactResolution>(512);
  // The timeline supplies the full attachment set on each revision. Replaying the same
  // objects through a smaller LRU would evict every entry and notify every reader again.
  private readonly seen = new WeakSet<ArtifactView>();
  /** A late request may have missed the first page and needs another pass. */
  private readonly wanted = new LruMap<string, "current" | "late">(512);
  private loading = false;
  private version = 0;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly sessionId: string,
    private readonly listArtifacts: (sessionId: string, cursor?: string) => Promise<ArtifactPage>,
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getVersion = (): number => this.version;

  /** Artifacts the transcript already holds: an attachment needs no list read to be named. */
  remember(artifacts: Iterable<ArtifactView>): void {
    let changed = false;
    for (const artifact of artifacts) {
      if (artifact.sessionId !== undefined && artifact.sessionId !== this.sessionId) continue;
      if (this.seen.has(artifact) && !this.wanted.has(artifact.artifactId) && !this.known.has(artifact.artifactId)) continue;
      this.seen.add(artifact);
      const prior = this.known.get(artifact.artifactId);
      if (prior?.state === "resolved" && prior.artifact === artifact) continue;
      this.known.set(artifact.artifactId, { state: "resolved", artifact });
      this.wanted.delete(artifact.artifactId);
      changed = true;
    }
    if (changed) this.notify();
  }

  /** Identity-stable per state, so a reader that compares resolutions re-renders only on change. */
  resolve(id: string): ArtifactResolution {
    return this.known.get(id) ?? PENDING;
  }

  /** Look the ids up, once each; only ids this directory has not settled start a list read. */
  request(ids: Iterable<string>): void {
    let added = false;
    for (const id of ids) {
      if (this.known.get(id) || this.wanted.get(id)) continue;
      this.wanted.set(id, this.loading ? "late" : "current");
      added = true;
    }
    if (added && !this.loading) {
      this.loading = true;
      queueMicrotask(() => void this.load());
    }
  }

  private async load(): Promise<void> {
    for (const id of [...this.wanted.keys()]) this.wanted.set(id, "current");
    try {
      let cursor: string | undefined;
      do {
        const page = await this.listArtifacts(this.sessionId, cursor);
        // A long search for one missing id must not displace the transcript's attachments.
        this.remember(page.artifacts.filter(artifact => this.wanted.has(artifact.artifactId)));
        if (!this.wanted.size) break;
        cursor = page.nextCursor;
      } while (cursor);
    } catch {
      // The ids that were not found are missing: a mention stays text, with no error to show.
    } finally {
      const again: string[] = [];
      for (const [id, phase] of this.wanted) {
        if (phase === "late") again.push(id);
        else this.known.set(id, MISSING);
      }
      this.wanted.clear();
      this.loading = false;
      this.notify();
      if (again.length > 0) this.request(again);
    }
  }

  private notify(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }
}
