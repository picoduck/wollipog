import { createHash } from "node:crypto";
import { campaignRepositoryLocation } from "@wollipog/protocol";
import { forgeRefKey } from "./campaign-forge-observations.js";

/** One merged head on its forge: the fact that settles a single `pr_merge` decision. */
export interface ForgeMerge {
  repository: string;
  pullRequest: number;
  headSha: string;
  /** Where GitLab says the merge request lives, when the proof reported it. */
  webUrl?: string;
}

const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");

/** The merge request a GitLab address names, keyed like `forgeRefKey`. An HTTP address keeps its
 * scheme, so it is never the HTTPS installation of the same host. */
function mergeRequestKey(webUrl: string | undefined, pullRequest: number): string | null {
  if (!webUrl || !URL.canParse(webUrl)) return null;
  const url = new URL(webUrl);
  const path = /^\/(.+?)(?:\/-)?\/merge_requests\/([1-9]\d*)$/u.exec(url.pathname);
  if (!path || Number(path[2]) !== pullRequest || (url.protocol !== "https:" && url.protocol !== "http:")) return null;
  return forgeRefKey({ repository: `${url.protocol === "http:" ? "http://" : ""}${url.host}/${path[1]!}`, number: pullRequest });
}

/** The claim every session shares. Repository names (a GitLab host and namespace included) ignore
 * letter case, so each spelling yields the same claim (#1450). GitLab's own address decides which
 * merge request it is, because `host` and `host:443` can be one installation or two. A settlement
 * from before addresses were recorded has only its written name. */
export function forgeMergeClaimDigest(merge: ForgeMerge): string {
  return digest({ claim: "forge-merge", pullRequest: mergeRequestKey(merge.webUrl, merge.pullRequest) ??
    forgeRefKey({ repository: merge.repository, number: merge.pullRequest }), headSha: merge.headSha });
}

/** The same merge by its written name alone. A claim keeps both, so a merge that is already claimed
 * is recognized by either: its address may have been unknown when it settled. */
export function forgeMergeNameDigest(merge: ForgeMerge): string {
  return forgeMergeClaimDigest({ ...merge, webUrl: undefined });
}

/** Whether the proof leaves open which merge request this is: a GitLab one without GitLab's own
 * address, which an older runner does not report. */
export function forgeMergeAddressUnknown(merge: Pick<ForgeMerge, "repository" | "pullRequest" | "webUrl">): boolean {
  return campaignRepositoryLocation(merge.repository)?.forge === "gitlab" && mergeRequestKey(merge.webUrl, merge.pullRequest) === null;
}

/** The session-scoped receipt of the same settlement, over the repository name as written. Its
 * format is stored data: upgrades recover earlier claims from it, and older versions read it. */
export function forgeMergeReceiptDigest(merge: ForgeMerge): string {
  return digest({ transport: "forge", repository: merge.repository, pullRequest: merge.pullRequest, headSha: merge.headSha });
}
