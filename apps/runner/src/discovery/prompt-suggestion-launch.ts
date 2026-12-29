import type { AgentDefinition } from "@wollipog/protocol";
import { resolveLaunchForAgent } from "../external/sources.js";
import type { SessionMeta } from "../session-store.js";

/** Whether the executable a Claude session starts next is the very file discovery saw list
 * `--prompt-suggestions` (#5538). Claude refuses to start on a flag it does not know, so any doubt
 * answers no: another target's executable, another launch, or a file replaced since discovery, which
 * `onTargetChanged` reports. Ask at each process start; a session's saved capabilities can be older
 * than the installed CLI. */
export function launchSupportsPromptSuggestions(
  launch: Pick<SessionMeta, "agentId" | "driver" | "context" | "command" | "args" | "executionTarget">,
  agents: AgentDefinition[],
  onTargetChanged?: () => void,
): boolean {
  // `launchTargetStillMatches` compares only the path in WSL, so a replaced file would go unnoticed.
  if (launch.driver !== "claude-code" || launch.context.kind !== "native") return false;
  // A container or cloud target runs its own executable, which discovery never saw.
  if (launch.executionTarget && launch.executionTarget.adapter !== "host") return false;
  const agent = agents.find((candidate) => candidate.id === launch.agentId);
  if (!agent?.capabilities?.supportsPromptSuggestions || !agent.installation?.targetIdentity) return false;
  const current = resolveLaunchForAgent(agents, launch.agentId, launch.driver, launch.context, onTargetChanged);
  // Launch preparation only appends to the agent's own arguments.
  return current !== null && current.command === launch.command &&
    current.args.every((arg, index) => launch.args[index] === arg);
}
