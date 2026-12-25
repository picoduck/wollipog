import { createHash } from "node:crypto";
import { campaignRepositoryLocation } from "@wollipog/protocol";
import { forgeRefKey } from "./campaign-forge-observations.js";

/** One merged head on its forge: the fact that settles a single `pr_merge` decision. */
export interface ForgeMerge {
  repository: string;
  pullRequest: number;
  headSha: string;
}

const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");

/** A GitLab host may spell its HTTPS port out or pad it with zeros and still name the same project. */
function withoutPortSpelling(repository: string): string {
  const location = campaignRepositoryLocation(repository);
  if (location?.forge !== "gitlab") return repository;
  const host = location.host.replace(/:0*([0-9]+)$/u, (_, port: string) => port === "443" ? "" : `:${port}`);
  return `${host}/${location.project}`;
}

/** The claim every session shares. GitHub and GitLab repository names (host and namespace included)
 * ignore letter case, so each accepted spelling yields the same claim (#1450). */
export function forgeMergeClaimDigest(merge: ForgeMerge): string {
  return digest({ claim: "forge-merge",
    pullRequest: forgeRefKey({ repository: withoutPortSpelling(merge.repository), number: merge.pullRequest }),
    headSha: merge.headSha });
}

/** The session-scoped receipt of the same settlement, over the repository name as written. Its
 * format is stored data: upgrades recover earlier claims from it, and older versions read it. */
export function forgeMergeReceiptDigest(merge: ForgeMerge): string {
  return digest({ transport: "forge", repository: merge.repository, pullRequest: merge.pullRequest, headSha: merge.headSha });
}
