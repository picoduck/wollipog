import { createHash } from "node:crypto";
import { forgeRefKey } from "./campaign-forge-observations.js";

/** One merged head on its forge: the fact that settles a single `pr_merge` decision. */
export interface ForgeMerge {
  repository: string;
  pullRequest: number;
  headSha: string;
}

const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");

/** The claim every session shares. GitHub and GitLab repository names (host and namespace included)
 * ignore letter case, so each spelling yields the same claim (#1450). A GitLab port is kept as
 * written: verified origins already omit a redundant one, so `host:443` is an HTTP endpoint and not
 * `host`, and glab may be configured to reach a bare host over HTTP. */
export function forgeMergeClaimDigest(merge: ForgeMerge): string {
  return digest({ claim: "forge-merge", pullRequest: forgeRefKey({ repository: merge.repository, number: merge.pullRequest }),
    headSha: merge.headSha });
}

/** The session-scoped receipt of the same settlement, over the repository name as written. Its
 * format is stored data: upgrades recover earlier claims from it, and older versions read it. */
export function forgeMergeReceiptDigest(merge: ForgeMerge): string {
  return digest({ transport: "forge", repository: merge.repository, pullRequest: merge.pullRequest, headSha: merge.headSha });
}
