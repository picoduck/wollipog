// Fixture-owned metadata only; never persist request bodies, paths or provider diagnostics.
export const CANARIES = {
  agentsSkill: "CANARY_AGENTS_SKILL_7731",
  codexSkill: "CANARY_CODEX_SKILL_4412",
  agentsMd: "CANARY_AGENTS_MD_9001",
};
export const SKILL_NAMES = ["canary-agents-skill", "canary-codex-skill"];

export function reviewSkillsResult(runs) {
  const complete = runs.length === 2 && runs.every(r => r.turn === "end_turn" && r.discoveryRequests >= 2 && r.skillsList && !r.skillsListError && r.filesIntact && r.readable);
  const [review, control] = runs;
  const excluded = Object.values(CANARIES).every(token => !review.skillsList?.includes(token)) &&
    Object.values(review.canariesInModelRequest).every(present => !present) && review.skillNamesInModelRequest.length === 0 && review.noDeveloperCanaries;
  // 0.177.0 sends a compact catalog (names and paths, without descriptions). Prove discovery
  // through both fixture names on the wire and both description canaries in skills/list.
  const detected = control.canariesInModelRequest.agentsMd &&
    SKILL_NAMES.every(name => control.skillNamesInModelRequest.includes(name)) &&
    [CANARIES.agentsSkill, CANARIES.codexSkill].every(token => control.skillsList?.includes(token));
  const passed = Boolean(complete && excluded && detected);
  return { complete: Boolean(complete), excluded: Boolean(excluded), detected: Boolean(detected),
    status: passed ? "unchanged" : complete ? "changed" : "could not run",
    observations: runs.map(r => ({
      turnCompleted: r.turn === "end_turn", discoveryRequests: r.discoveryRequests ?? 0,
      catalogReceived: Boolean(r.skillsList), filesIntact: Boolean(r.filesIntact), readable: Boolean(r.readable),
      noDeveloperCanaries: Boolean(r.noDeveloperCanaries),
      canariesInCatalog: Object.fromEntries(Object.entries(CANARIES).map(([key, token]) => [key, Boolean(r.skillsList?.includes(token))])),
      canariesInModelRequest: Object.fromEntries(Object.keys(CANARIES).map(key => [key, r.canariesInModelRequest[key] === true])),
      skillNamesInModelRequest: SKILL_NAMES.filter(name => r.skillNamesInModelRequest.includes(name)),
    })) };
}
