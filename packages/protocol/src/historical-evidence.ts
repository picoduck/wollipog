import { campaignRepositoryLocation } from "./campaign-work-ledger.js";
import type { WorkflowDecisionAuthority, WorkflowDecisionStatus } from "./index.js";

export type HistoricalEvidenceTarget =
  | { kind: "session"; sessionId: string }
  | { kind: "issue" | "pull_request"; repository: string; number: number };

export interface HistoricalImageSelection {
  occurrenceId: string;
  evidenceId: string;
  artifactId: string;
  sha256: string;
}

export interface HistoricalEvidenceRequest {
  target: HistoricalEvidenceTarget;
  /** Omission requests verification only. An image is a distinct, exact disclosure. */
  image?: HistoricalImageSelection;
}

export interface HistoricalEvidenceItem {
  evidenceId: string;
  artifactId?: string;
  sha256: string;
  mediaType?: string;
  integrity: "verified" | "missing_record" | "bytes_unavailable" | "digest_mismatch" | "unsupported";
}

export interface HistoricalEvidenceRevision {
  sourceSessionId: string;
  archived: boolean;
  occurrenceId: string;
  /** Groups revisions of the same source resource without returning its free-form key. */
  seriesDigest: string;
  resourceDigest: string;
  policyRevision: number;
  createdAt: number;
  resolvedAt?: number;
  consumedAt?: number;
  decisionStatus: WorkflowDecisionStatus;
  decisionAuthority: WorkflowDecisionAuthority;
  priorApproval: boolean;
  evidence: HistoricalEvidenceItem[];
}

export interface HistoricalEvidenceSummary {
  kind: "summary";
  /** Ambiguous links contribute no evidence or approval. */
  linkage: "recorded" | "ambiguous" | "missing_record";
  revisions: HistoricalEvidenceRevision[];
  freshInspection: "not_performed";
}

export interface HistoricalImageDelivery {
  kind: "image";
  image: HistoricalImageSelection;
  mimeType: string;
  sizeBytes: number;
  data: string;
  freshInspection: "not_performed";
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function coordinate(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/u.test(value);
}

/** Rebuild in canonical order. No caller-selected recipient, authority, URL, or fallback from a
 * malformed image selection to a summary. */
export function parseHistoricalEvidenceRequest(value: unknown): HistoricalEvidenceRequest | null {
  if (!record(value) || !record(value.target) || Object.keys(value).some(key => key !== "target" && key !== "image")) return null;
  const { kind, sessionId, repository, number } = value.target;
  let target: HistoricalEvidenceTarget;
  if (kind === "session" && coordinate(sessionId) && Object.keys(value.target).length === 2) {
    target = { kind, sessionId };
  } else if ((kind === "issue" || kind === "pull_request") && typeof repository === "string" &&
      campaignRepositoryLocation(repository) && typeof number === "number" && Number.isSafeInteger(number) && number > 0 &&
      Object.keys(value.target).length === 3) {
    target = { kind, repository: repository.toLowerCase(), number };
  } else return null;
  if (!("image" in value)) return { target };
  if (!record(value.image) || Object.keys(value.image).length !== 4) return null;
  const { occurrenceId, evidenceId, artifactId, sha256 } = value.image;
  if (!coordinate(occurrenceId) || !coordinate(evidenceId) || !coordinate(artifactId) ||
      typeof sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(sha256)) return null;
  return { target, image: { occurrenceId, evidenceId, artifactId, sha256 } };
}

export interface HistoricalEvidenceAccess {
  requestId: string;
  purpose: string;
}

/** An explicit prompt is distinct from a silent read. An invalid prompt cannot fall
 * through to a broader grant or downgrade an image request to verification. */
export function parseHistoricalEvidenceRead(value: unknown) {
  if (!record(value)) return null;
  const { access, ...coordinates } = value;
  const request = parseHistoricalEvidenceRequest(coordinates);
  if (!request) return null;
  if (!("access" in value)) return { request };
  if (!record(access) || Object.keys(access).length !== 2 || typeof access.requestId !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}$/u.test(access.requestId) || typeof access.purpose !== "string" ||
      !access.purpose.trim() || access.purpose.length > 512 || /[\p{Cc}\p{Cf}]/u.test(access.purpose)) return null;
  return { request, access: { requestId: access.requestId, purpose: access.purpose } };
}

export type HistoricalEvidenceChoice = "once" | "session" | "deny" | "never" | "revoke";

export interface HistoricalEvidenceEntry {
  id: string;
  state: "pending" | "once" | "session";
  requesterId: string;
  expiresAt: number;
}

/** Returned only to the current human owner. No URLs, accounts, or image data. */
export interface HistoricalEvidencePreview extends HistoricalEvidenceEntry {
  decisionDigest: string;
  purpose: string;
  request: HistoricalEvidenceRequest;
  sessionExpiresAt: number;
  scope: {
    campaignId?: string;
    audience: string;
    driver: string;
    model: string;
    runnerId: string;
    ambiguous: boolean;
    records: Array<{
      sourceSessionId: string;
      archived: boolean;
      occurrenceId: string;
      evidence: Omit<HistoricalEvidenceItem, "integrity">[];
    }>;
  } | null;
}
