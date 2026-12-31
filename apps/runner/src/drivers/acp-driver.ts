/** AcpDriver — adapts the AcpClient to the Driver interface. */

import type { PromptImage, SessionConfig } from "@wollipog/protocol";
import { AcpClient } from "../acp.js";
import { killTree, ProviderProcessLedger, spawnAgent } from "../spawn.js";
import type {
  Driver,
  DriverCallbacks,
  DriverCommandInput,
  DriverOptions,
  PreparedDriverCommand,
  PromptSuggestionAnswer,
  PromptSuggestionRequest,
  PromptSuggestionSource,
  StopReason,
} from "./driver.js";

export class AcpDriver implements Driver {
  readonly requiresCurrentDelegatedPermission: boolean;
  /** ACP's `usage_update` tells the context's size and cost, never a turn's tokens. */
  readonly turnsReportNoUsage = true;
  private readonly promptSuggestions?: PromptSuggestionSource;
  private readonly client: AcpClient;
  private sessionId: string | null = null;
  private readonly resumeId: string | undefined;
  private readonly initialConfig: SessionConfig;
  private readonly orchestrator: boolean;
  private readonly orchestratorRole: boolean;
  private readonly preparedCommands = new WeakSet<object>();
  /** The agent process. It is spawned without a descendant owner, so its boundary terminates
   * survivors when it closes and the ledger proves it individually. Terminals are proven by the
   * client's terminal service. */
  private readonly processes: ProviderProcessLedger;
  private readonly proofs = new Map<boolean, Promise<boolean>>();

  constructor(
    opts: DriverOptions,
    cb: DriverCallbacks,
    deps: { spawn?: typeof spawnAgent; kill?: typeof killTree;
      antigravityAppArmorFix?: (executable: string | undefined) => string | undefined;
      antigravityAppArmorRestrictsUserNamespaces?: () => boolean;
      providerTurnSettleMs?: number;
      providerTurnResponseSettleMs?: number } = {},
  ) {
    this.requiresCurrentDelegatedPermission = opts.acpCompatibility?.profile === "antigravity" &&
      opts.acpCompatibility.campaignOperationAttestation === true;
    this.processes = new ProviderProcessLedger({ cgroup: opts.reviewWriterCgroup, processOwnership: opts.processOwnership });
    this.orchestrator = opts.config.permissionMode === "orchestrator";
    // The coupled preset above is only one way to hold the Orchestrator role; runner-owned role
    // metadata is another, and it survives a session that does not carry the preset literal. The
    // exact-adapter identity assertion must key on the role, so that moving ACP off the preset can
    // never silently drop it. Either signal alone arms the assertion, so this is never weaker than
    // the preset check it replaces — including for legacy sessions that predate `orchestrator`.
    this.orchestratorRole = this.orchestrator || opts.orchestrator != null;
    this.client = new AcpClient(
      {
        command: opts.command,
        args: opts.args,
        cwd: opts.cwd,
        env: opts.env,
        ...(opts.scrubInheritedEnv?.length ? { scrubInheritedEnv: opts.scrubInheritedEnv } : {}),
        ...(opts.acpCompatibility ? { compatibility: opts.acpCompatibility } : {}),
        initialPermissionMode: opts.config.permissionMode,
        managedWorktreeProtections: opts.managedWorktreeProtections,
        context: opts.context,
        initialCommands: opts.resumeId ? opts.capabilities?.slashCommands : undefined,
        sessionContext: opts.acpSessionContext,
        agentControlServerName: opts.acpAgentControlServerName,
        antigravitySkills: opts.antigravitySkills,
        artifactGuidance: opts.artifactGuidance,
        ...(opts.acpConversationHandoff ? { conversationHandoff: opts.acpConversationHandoff } : {}),
        ...(opts.resumeId && opts.acpResumedConversationCwd ? { resumedConversationCwd: opts.acpResumedConversationCwd } : {}),
        isolation: opts.isolation,
        reviewWriterCgroup: opts.reviewWriterCgroup,
        containerAgentLaunch: true,
        cloudAgentLaunch: true,
        orchestrator: this.orchestrator,
        orchestratorRole: this.orchestratorRole,
        descendantMarker: opts.descendantMarker,
      },
      cb,
      {
        spawn: (spawnOptions) => {
          this.processes.assertOpen();
          return this.processes.launch(deps.spawn ?? spawnAgent, spawnOptions);
        },
        kill: deps.kill ?? killTree,
        ...(deps.antigravityAppArmorFix ? { antigravityAppArmorFix: deps.antigravityAppArmorFix } : {}),
        ...(deps.antigravityAppArmorRestrictsUserNamespaces
          ? { antigravityAppArmorRestrictsUserNamespaces: deps.antigravityAppArmorRestrictsUserNamespaces } : {}),
        ...(deps.providerTurnSettleMs !== undefined ? { providerTurnSettleMs: deps.providerTurnSettleMs } : {}),
        ...(deps.providerTurnResponseSettleMs !== undefined ? { providerTurnResponseSettleMs: deps.providerTurnResponseSettleMs } : {}),
      },
    );
    this.promptSuggestions = opts.promptSuggestions;
    this.resumeId = opts.resumeId;
    this.initialConfig = this.providerConfig(opts.config);
  }

  get pid(): number | undefined {
    return this.client.pid;
  }

  agentSessionId(): string | null {
    // Persisted only after the handshake proves whether this adapter can resume/load it later.
    return this.sessionId;
  }

  initialize(): Promise<void> {
    return this.client.initialize();
  }

  async newSession(cwd: string): Promise<string> {
    this.sessionId = this.resumeId
      ? await this.client.resumeSession(this.resumeId, cwd)
      : await this.client.newSession(cwd);
    await this.client.restoreInitialConfig(this.initialConfig);
    return this.sessionId;
  }

  prompt(text: string, images?: PromptImage[], slashCommand?: string): Promise<StopReason> {
    return this.client.prompt(text, images, slashCommand);
  }

  prepareCommand(input: DriverCommandInput): PreparedDriverCommand {
    if (this.orchestrator) {
      throw new Error("the Orchestrator preset does not allow ACP provider commands");
    }
    if (input.executionMode !== "structured") {
      throw new Error(`ACP does not support ${input.executionMode} session commands`);
    }
    if (!input.commandName || /\s/u.test(input.commandName)) {
      throw new Error("invalid ACP command name");
    }
    const prepared = Object.freeze({
      commandName: input.commandName,
      argumentText: input.argumentText,
      executionMode: "structured" as const,
    }) as PreparedDriverCommand;
    this.preparedCommands.add(prepared);
    return prepared;
  }

  invokeCommand(command: PreparedDriverCommand): Promise<StopReason> {
    if (!this.preparedCommands.delete(command)) {
      throw new Error("session command was not prepared by this ACP driver");
    }
    return this.client.invokeCommand(command.commandName, command.argumentText);
  }

  setConfig(config: SessionConfig): Promise<void> {
    return this.client.setConfig(this.providerConfig(config));
  }

  private providerConfig(config: SessionConfig): SessionConfig {
    if (!this.orchestrator || config.permissionMode !== "orchestrator") return config;
    const { permissionMode: _permissionMode, ...providerConfig } = config;
    return providerConfig;
  }

  canRequestPromptSuggestion(): boolean {
    return this.promptSuggestions?.available() === true;
  }

  async requestPromptSuggestion(request: PromptSuggestionRequest): Promise<PromptSuggestionAnswer> {
    return this.promptSuggestions ? this.promptSuggestions.request(request) : { text: null };
  }

  cancel(): void {
    this.client.cancel();
  }

  resolvePermission(requestId: string, optionId: string | null): boolean {
    return this.client.resolvePermission(requestId, optionId);
  }

  answerQuestion(requestId: string, answers: Record<string, string | string[]>, action?: "submit" | "dismiss"): boolean {
    return this.client.answerQuestion(requestId, answers, action);
  }

  logout(): Promise<void> {
    return this.client.logout();
  }

  async close(): Promise<boolean> {
    const closed = await this.client.closeSession();
    if (closed) this.sessionId = null;
    return closed;
  }

  dispose(): void {
    this.client.dispose();
  }

  /** See Driver.proveProcessTreeExit: the agent's tree and every client terminal's tree. WSL and
   * Windows launches, and spawns without a pid, have no POSIX boundary and stay unproven. */
  proveProcessTreeExit(options: { terminate: boolean }): Promise<boolean> {
    const existing = this.proofs.get(options.terminate);
    if (existing) return existing;
    const proof = Promise.all([this.processes.prove(options), this.client.proveTerminalTreesGone()])
      .then((results) => results.every(Boolean), () => false);
    this.proofs.set(options.terminate, proof);
    return proof;
  }
}
