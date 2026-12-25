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
 * letter case, so each spelling yields the same claim (#1450). GitLab's own address decides when the
 * proof reported it, because `host` and `host:443` can be one installation or two. Without it the
 * name is used as written, which an armed merge's proof already requires to be that address. */
export function forgeMergeClaimDigest(merge: ForgeMerge): string {
  return digest({ claim: "forge-merge", pullRequest: mergeRequestKey(merge.webUrl, merge.pullRequest) ??
    forgeRefKey({ repository: merge.repository, number: merge.pullRequest }), headSha: merge.headSha });
}

/** Whether only GitLab's own address can say which merge request this is: its written port is the
 * HTTPS default or zero-padded, and an older runner did not report the address. */
export function forgeMergeAddressUnknown(merge: Pick<ForgeMerge, "repository" | "pullRequest" | "webUrl">): boolean {
  const location = campaignRepositoryLocation(merge.repository);
  if (location?.forge !== "gitlab" || mergeRequestKey(merge.webUrl, merge.pullRequest) !== null) return false;
  const written = `https://${location.host}`;
  return !URL.canParse(written) || new URL(written).host !== location.host.toLowerCase();
}

/** The session-scoped receipt of the same settlement, over the repository name as written. Its
 * format is stored data: upgrades recover earlier claims from it, and older versions read it. */
export function forgeMergeReceiptDigest(merge: ForgeMerge): string {
  return digest({ transport: "forge", repository: merge.repository, pullRequest: merge.pullRequest, headSha: merge.headSha });
}
