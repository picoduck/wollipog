import { createHash } from "node:crypto";
import { CAMPAIGN_ISSUE_FACT_LIMITS, DECISION_QUESTION_PARAMETER_MAX_CHARS, initialScopeRepositoryLimits, scopeProposalRepositoryConstraints, scopeProposalRepositoryLimits,
  type CampaignAuthorityOperation, type CampaignIssueFacts, type CampaignScopeCheckView, type CampaignScopeProposal, type FullControlInitialScope,
  SCOPE_GRANT_DEFAULT_SELECTION_COUNT } from "@wollipog/protocol";
import type { DecisionOccurrenceRecord } from "./db.js";
import { DECISION_KINDS, DecisionInputError, decisionRequestDigest, prepareDecision, type DecisionInputs } from "./decision-kinds.js";
import { hasPossibleCountOutsideIssueReferences } from "./scope-grant.js";

/**
 * The Decision Model's constraint check of an Orchestrator's scope proposal (#4282): what it reads,
 * how a repeated proposal joins its occurrence, and how Campaign Status reads the outcome.
 *
 * The owner's exact message is the only instruction-like text; the proposal, every issue fact and
 * the campaign's admitted bounds are quoted, untrusted data. The questions are the `scope_check`
 * kind's own (`SCOPE_CHECK_TYPED`), parameterized per owner-named issue and per chosen issue and
 * stated constraint, and none asks about priority.
 */

/** Room the issue facts may take in one Decision input. Each body excerpt starts at its share of
 * this and shrinks until the rendered input, questions and markup escaping included, fits. */
const ISSUE_FACTS_BUDGET_CHARS = 24_000;

/** What the check reads about the campaign besides the proposal. */
export interface ScopeCheckCampaign {
  repository: string;
  /** Every repository the campaign holds (#4117): what the owner's words could limit it to. */
  repositories?: readonly string[];
  /** The operations the boundary grants now. */
  operations: readonly CampaignAuthorityOperation[];
  /** Issues already in scope in `repository`. */
  inScope: readonly number[];
  /** Issues already in scope in the campaign's other repositories (#4118). */
  otherInScope?: ReadonlyArray<{ repository: string; number: number }>;
  /** The admitted initial scope, for a later addition. */
  admitted?: FullControlInitialScope;
}

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const oneLine = (value: string) => value.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();

/** `owner/repo#12 Title`, bounded so a suffix still fits the question parameter. */
function issueLabel(repository: string, number: number, title: string, room: number): string {
  const head = `${repository}#${number}`;
  const rest = oneLine(title);
  const full = `${head} ${rest}`;
  if (!rest || room <= head.length + 2) return head;
  return full.length <= room ? full : `${full.slice(0, room - 1)}…`;
}

/** The question parameters: one per owner-named issue, one per chosen issue and stated constraint.
 * Every parameter fits the framework's bound with the constraint whole: the issue's title shortens
 * first, then goes, and when even the bare reference and the whole constraint can't fit, the result
 * is null, so the proposal is never checked against part of a constraint and goes to the owner. */
export function scopeCheckParameters(repository: string, proposal: Pick<CampaignScopeProposal, "issues" | "constraints" | "repositoryConstraint" | "repositoryConstraints" | "repositoryLimitVerified">): Record<string, string[]> | null {
  const max = DECISION_QUESTION_PARAMETER_MAX_CHARS;
  const named = proposal.issues.filter((issue) => issue.origin === "owner_named")
    .map((issue) => issueLabel(issue.repository ?? repository, issue.number, issue.title, max));
  const chosen = proposal.issues.filter((issue) => issue.origin === "orchestrator_chosen");
  const pairs: string[] = [];
  for (const issue of chosen) {
    const home = issue.repository ?? repository;
    for (const constraint of proposal.constraints) {
      const suffix = ` — ${oneLine(constraint)}`;
      const reference = `${home}#${issue.number}`;
      if (reference.length + suffix.length > max) return null;
      pairs.push(`${issueLabel(home, issue.number, issue.title, max - suffix.length)}${suffix}`);
    }
  }
  // A repository limit is the agent's claim about the owner's words, so the check judges each name
  // (#4117, #4118). A list with a name that resolved to nothing limits nothing, so none is asked.
  const limits = !proposal.repositoryLimitVerified && scopeProposalRepositoryLimits(proposal).length
    ? scopeProposalRepositoryConstraints(proposal).map((item) => `${oneLine(item.name)} — ${item.repository}`) : [];
  if (limits.some((limit) => limit.length > max)) return null;
  return { ...(named.length ? { named_asked_for: named } : {}), ...(pairs.length ? { constraint_met: pairs } : {}), ...(limits.length ? { repository_limit: limits } : {}) };
}

/** An issue's facts, with `repository` when it is outside the campaign's launch repository (#4118). */
export type ScopeCheckIssueFacts = CampaignIssueFacts & { repository?: string };

function inputsWith(ownerMessage: string, proposal: CampaignScopeProposal, explanation: string, facts: readonly ScopeCheckIssueFacts[],
  campaign: ScopeCheckCampaign, excerpt: number, questions: DecisionInputs["questions"]): DecisionInputs {
  return {
    ownerMessage,
    data: {
      proposal: JSON.stringify({
        issues: proposal.issues.map((issue) => ({ ...(issue.repository ? { repository: issue.repository } : {}), number: issue.number, origin: issue.origin, rationale: issue.rationale })),
        requestedCount: proposal.requestedCount, constraints: proposal.constraints, withheldOperations: proposal.withheldOperations,
        ...(scopeProposalRepositoryConstraints(proposal).length ? { repositoryConstraints: scopeProposalRepositoryConstraints(proposal) } : {}),
        rationale: explanation,
      }),
      issues: JSON.stringify(facts.map((fact) => ({ ...(fact.repository ? { repository: fact.repository } : {}), number: fact.number, title: fact.title, state: fact.state, labels: fact.labels,
        bodyExcerpt: fact.bodyExcerpt.slice(0, excerpt) }))),
      campaign: JSON.stringify({
        repository: campaign.repository, operations: campaign.operations, inScope: campaign.inScope,
        ...(campaign.repositories?.length ? { repositories: campaign.repositories } : {}),
        ...(campaign.otherInScope?.length ? { otherInScope: campaign.otherInScope } : {}),
        ...(campaign.admitted ? { admitted: { requestedCount: campaign.admitted.requestedCount, constraints: campaign.admitted.constraints,
          withheldOperations: campaign.admitted.withheldOperations,
          ...(initialScopeRepositoryLimits(campaign.admitted).length ? { repositoryLimits: initialScopeRepositoryLimits(campaign.admitted) } : {}) } } : {}),
      }),
    },
    questions,
  };
}

/** The check's inputs, or null when even issue facts without body excerpts, or the questions, cannot
 * fit one Decision call: such a proposal is never checked in part, so it is the owner's. */
export function scopeCheckInputs(ownerMessage: string, proposal: CampaignScopeProposal, explanation: string,
  facts: readonly ScopeCheckIssueFacts[], campaign: ScopeCheckCampaign): DecisionInputs | null {
  // A constraint too long to ask whole beside the issue's reference is never asked in part.
  const parameters = scopeCheckParameters(campaign.repository, proposal);
  if (!parameters) return null;
  // The floors have matched the proposal to the written issue references. A literal list has a
  // size, but it doesn't supply a separate count. Only omit the question for a complete first
  // message with an exact owner-named list and no possible count outside the references.
  const exactListWithoutCount = proposal.initial && proposal.requestedCount === null && proposal.issues.length > 0 &&
    proposal.issues.every((issue) => issue.origin === "owner_named") &&
    !proposal.checks.includes("unreferenced_named_issues") && !proposal.checks.includes("unproposed_references") &&
    sha256(ownerMessage) === proposal.messageDigest && !hasPossibleCountOutsideIssueReferences(ownerMessage);
  const questions = { parameters, ...(exactListWithoutCount ? { omit: ["count_consistent"] } : {}) };
  const start = Math.max(200, Math.min(CAMPAIGN_ISSUE_FACT_LIMITS.bodyExcerptChars,
    Math.floor(ISSUE_FACTS_BUDGET_CHARS / Math.max(1, facts.length)) - 400));
  for (const excerpt of [start, Math.floor(start / 2), Math.floor(start / 4), 200, 0]) {
    const inputs = inputsWith(ownerMessage, proposal, explanation, facts, campaign, excerpt, questions);
    if (scopeCheckInputDigest(inputs) !== null) return inputs;
  }
  return null;
}

/** The digest the runtime records for these inputs, or null when they exceed one Decision call. */
export function scopeCheckInputDigest(inputs: DecisionInputs): string | null {
  try {
    return decisionRequestDigest(DECISION_KINDS.scope_check, prepareDecision(DECISION_KINDS.scope_check, inputs).rendered);
  } catch (error) {
    if (error instanceof DecisionInputError) return null;
    throw error;
  }
}

/** How many distinct checks one set of additions gets at one boundary and scope revision. A revised
 * proposal of the same issues (another constraint, another count) is checked again up to this many
 * times; after that it is the owner's, so rewording a proposal can never shop for an admit. */
export const SCOPE_CHECKS_PER_ADDITIONS = 3;

/** An issue's identity in a check's key: a launch issue's number, and `owner/repo#n` for another
 * repository's (#4118), so a launch-only proposal keeps the key it always had. */
const issueKey = (issue: { repository?: string; number: number }): number | string => issue.repository ? `${issue.repository}#${issue.number}` : issue.number;
const byIssueKey = (a: number | string, b: number | string) => typeof a === "number" && typeof b === "number" ? a - b :
  typeof a === "number" ? -1 : typeof b === "number" ? 1 : a < b ? -1 : a > b ? 1 : 0;

/** The key prefix every check of these additions at this boundary and scope revision shares. */
export function scopeCheckAdditionsPrefix(rootId: string, boundaryRevision: number, revision: number, additions: ReadonlyArray<number | string>): string {
  const subject = sha256(JSON.stringify([...additions].sort(byIssueKey))).slice(0, 24);
  return `scope_check:${rootId}:${boundaryRevision}:${revision}:${subject}:`;
}

const normalized = (value: string) => oneLine(value).toLowerCase();

/** One check per campaign, boundary revision, scope revision and proposal as structured: its
 * additions with their origins, the count, the constraints (normalized, deduplicated and sorted, so
 * casing, spacing or order buys nothing) and the withheld operations. The rationale stays out, so a
 * reworded rationale joins the recorded occurrence and returns its verdict, its owner request or its
 * admission: rewording never buys a second verdict. */
export function scopeCheckKey(rootId: string, boundaryRevision: number, revision: number,
  proposal: Pick<CampaignScopeProposal, "issues" | "requestedCount" | "constraints" | "withheldOperations" | "repositoryConstraint" | "repositoryConstraints" | "repositoryLimitVerified">): string {
  const named = scopeProposalRepositoryConstraints(proposal);
  const subject = sha256(JSON.stringify({
    issues: [...proposal.issues].map((issue) => [issueKey(issue), issue.origin]).sort((a, b) => byIssueKey(a[0] as number | string, b[0] as number | string)),
    requestedCount: proposal.requestedCount, constraints: [...new Set(proposal.constraints.map(normalized))].sort(),
    withheldOperations: [...new Set(proposal.withheldOperations)].sort(),
    ...(proposal.repositoryLimitVerified ? { repositoryLimitVerified: true } : {}),
    // The limit the check reads, by what it resolved to; left out when absent, and one name keeps the
    // shape it always had, so older keys still join.
    ...(named.length === 1 ? { repository: named[0]!.repository } : {}),
    ...(named.length > 1 ? { repositories: named.map((item) => item.repository ?? "").sort() } : {}),
  })).slice(0, 32);
  return `${scopeCheckAdditionsPrefix(rootId, boundaryRevision, revision, proposal.issues.map(issueKey))}${subject}`;
}

/** The count a proposal's chosen issues may not exceed (#4282, as #4102). A later addition is bound
 * by the admitted count, never by its own; an initial proposal by the count it read, which a floor
 * proves the message writes and the check confirms; with none, the default selection of 3. */
export function scopeProposalChosenLimit(proposal: Pick<CampaignScopeProposal, "requestedCount">, admitted?: FullControlInitialScope, ceiling = 100): number {
  if (admitted) return admitted.requestedCount ?? SCOPE_GRANT_DEFAULT_SELECTION_COUNT;
  return proposal.requestedCount === "all" ? ceiling : proposal.requestedCount ?? SCOPE_GRANT_DEFAULT_SELECTION_COUNT;
}

/** A check's occurrence as Campaign Status shows it. */
export function scopeCheckView(occurrence: DecisionOccurrenceRecord): CampaignScopeCheckView {
  return {
    occurrenceId: occurrence.occurrenceId,
    state: occurrence.state,
    ...(occurrence.verdict ? { verdict: occurrence.verdict } : {}),
    ...(occurrence.reason ? { reason: occurrence.reason } : {}),
    ...(occurrence.failureClass ? { failureClass: occurrence.failureClass as CampaignScopeCheckView["failureClass"] } : {}),
    ...(occurrence.typedAnswers ? { typedAnswers: occurrence.typedAnswers } : {}),
  };
}
