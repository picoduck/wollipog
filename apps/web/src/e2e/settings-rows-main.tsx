import { promptSuggestionAgents } from "../prompt-suggestion-agents.js";
import { ReviewSettingsPanel } from "../components/ReviewSettingsPanel.js";
import React from "react";
import { createRoot } from "react-dom/client";
import {
  AboutPanel,
  AppearancePanel,
  BehaviorPanel,
  NavigationRailPanel,
  NetworkPanel,
  NotificationsPanel,
  SettingsView,
} from "../components/SettingsView.js";
import {
  ANTIGRAVITY_FULL_PERMISSIONS_MODE,
  ARCHIVED_HISTORY_RETENTION_LIMITS,
  DEFAULT_DICTATION_SETTINGS,
  DEFAULT_ORCHESTRATOR_DEFAULTS,
  DICTATION_CLEANUP_MODELS,
  DICTATION_TRANSCRIPTION_MODELS,
  managedModelChoices,
  type AgentHarnessDefaultConfig,
  type AgentHarnessDefaultsView,
  type ArchivedHistoryRetentionView,
  type DictationKeySource,
  type DictationView,
  type VideoReviewSettingsStatus,
} from "@wollipog/protocol";
import { AgentDefaultsPanel } from "../components/AgentDefaultsPanel.js";
import { AssistantConnectionsGroup } from "../components/AssistantConnectionsGroup.js";
import { AssistantDelegationPanel } from "../components/AssistantDelegationPanel.js";
import { AssistantThreadDefaultsPanel } from "../components/AssistantThreadDefaultsPanel.js";
import { ArchivedHistoryRetentionPanel } from "../components/ArchivedHistoryRetentionPanel.js";
import { OrchestratorSettingsPanel } from "../components/OrchestratorSettingsPanel.js";
import { FeedbackProvider } from "../components/FeedbackProvider.js";
import { interceptLeave, interceptTraversal } from "../leave-guard.js";
import { HistoryPositions } from "../history-position.js";
import { SettingsGroup, StaticRow } from "../components/ui/SettingsRows.js";
import { NumberFields } from "./setting-number-fields.js";
import { RowKinds } from "./setting-row-kinds.js";
import { ApprovalsPanel } from "../components/ApprovalsPanel.js";
import { createApiClient } from "../api.js";
import { ApiProvider } from "../api-context.js";
import type { ApiTransport } from "../api-transport.js";
import type { DecisionModelSettingsView, DecisionModelTestResult } from "@wollipog/protocol";
import { aboutUpdateFixture, isAboutUpdateState } from "./about-update-fixtures.js";
import {
  COLOR_SCHEMES,
  DENSITY_OPTIONS,
  THEME_OPTIONS,
  applySchemeToDocument,
  parseColorScheme,
  type ColorScheme,
} from "../theme.js";
import { SETTINGS_SECTIONS, viewFromPath, viewPath, type SettingsSection, type View } from "../navigation.js";
import { browserInstanceManager, InstancesContextProvider, type InstanceManager } from "../instances-context.js";
import type { TailnetAccessSetting } from "../tailnet-access.js";
import { DecisionModelPanel } from "../components/DecisionModelPanel.js";
import { DECIDED } from "./decision-model-fixtures.js";
import { UNAVAILABLE_CHILD_BEHAVIOR, UNAVAILABLE_CHILD_CAPABILITIES } from "./unavailable-child-choices.js";
import "../styles.css";

/**
 * Settings as App.tsx actually builds it, in a state chosen by the URL.
 *
 * Mounting the row primitives standalone was not enough: a rule scoped to a wrapper the fixture
 * omitted would break the affordance in production while never matching here, and the contrast
 * measurement was wrong for the same reason, sampling the body background rather than the surface
 * the controls actually sit on.
 *
 * Review then found the same class of hole one level down. It is not enough to reproduce the
 * ANCESTORS; sibling position matters too, because `:last-child` and `:only-child` are ordinary
 * selectors. An earlier fixture put its busy switch third of four and Keyboard Shortcuts first of
 * two, so `.ui-row-switch.is-busy:last-child .ui-switch { opacity: 0 }` and
 * `.ui-row-nav:only-child .ui-row-chevron { opacity: 0 }` each erased a real production affordance
 * while every assertion here stayed green.
 *
 * And then it found the hole this file itself was: the fixture went on rendering a `Modal`, a
 * `.settings-dialog`, a Done button and the old four-section topology for a whole round after
 * Settings became a ROUTE. It reproduced a screen that no longer existed, so any route-layout
 * regression could ship with the suite green.
 *
 * The fix is structural rather than another careful copy: the harness imports the SAME panel
 * components the shell renders, so there is no second description of the topology to drift out of
 * step. What stays fixture-specific is only what the shell holds state for — the push and tailnet
 * settings, which are props precisely so that both callers can supply them.
 */

const STATES = ["rest", "busy-on", "busy-off", "disabled"] as const;
type State = (typeof STATES)[number];

/**
 * Production's rows are conditional, so "the" topology is a set of them.
 *
 * `NotifyRow` returns null when notifications are unsupported, `PushRow` when push is unavailable
 * (which includes Tauri), and the Tailnet switch is replaced by a disabled explanation when
 * Tailscale is absent. A fixture that always renders both notification switches and always the live
 * Tailnet row still misses `.settings-options > .ui-row-switch:only-child .ui-switch
 * { opacity: 0 }`, which erases Desktop Alerts wherever push is unavailable.
 *
 * `minimal` is the permutation that makes those match: one notification row, and Network in its
 * unavailable form.
 */
const TOPOLOGIES = ["full", "minimal"] as const;
type Topology = (typeof TOPOLOGIES)[number];

/**
 * Settings › Network's Tailnet Access in each state the desktop shell can report (#3027), or
 * `browser`, where there is no desktop shell and so no Tailnet group. Without `tailnet`, the row
 * follows `state` and `topology` as every other row does.
 */
const TAILNET_STATES = [
  "browser", "off", "on", "restarting", "unavailable", "unmanaged", "checking", "read-failed", "write-failed",
  "write-retry",
] as const;
type TailnetState = (typeof TAILNET_STATES)[number];

/**
 * `write-retry`: a failed write whose Try Again saves as the shell's hook does, clearing the failure
 * and staying busy, until the test settles it with `window.settleTailnetWrite(saved)` (#3190).
 */
type TailnetRetryPhase = "failed" | "saving" | "saved";
declare global {
  interface Window { settleTailnetWrite?: (saved: boolean) => void }
}

function tailnetFixture(state: Exclude<TailnetState, "write-retry">): TailnetAccessSetting {
  const base: TailnetAccessSetting = {
    status: { available: true, enabled: false, managed: true },
    loading: false,
    desktop: true,
    busy: false,
    error: null,
    toggle: () => undefined,
    retry: () => undefined,
  };
  switch (state) {
    case "browser": return { ...base, status: null, desktop: false };
    case "off": return base;
    case "on": return { ...base, status: { available: true, enabled: true, managed: true } };
    case "restarting": return { ...base, busy: true };
    case "unavailable": return { ...base, status: { available: false, enabled: false, managed: true } };
    case "unmanaged": return { ...base, status: { available: true, enabled: false, managed: false } };
    case "checking": return { ...base, status: null, loading: true };
    case "read-failed": return { ...base, status: null, error: "The desktop shell did not answer." };
    case "write-failed": return {
      ...base,
      error: "Tailscale refused the change. Check that the Tailscale app is running, then try again.",
    };
  }
}

/** The desktop app connected to a saved remote server, with Connections › Instances available. */
const desktopInstances: InstanceManager = {
  ...browserInstanceManager,
  desktopMultiInstance: true,
  activeProfile: {
    id: "studio",
    serverInstanceId: "studio",
    kind: "remote",
    label: "Home Studio",
    // 40 characters, as a MagicDNS address usually is: Connected To must show all of it (#3159).
    origin: "https://home-studio-01.tail4a3b2c.ts.net",
    createdAt: "",
  },
};

const harnessDefaultsView: AgentHarnessDefaultsView = {
  defaults: [
    {
      agentId: "codex",
      driver: "codex-app-server",
      context: { kind: "native" },
      name: "Codex App Server",
      installations: [{
        runnerId: "fixture-runner",
        machineName: "Build Machine",
        online: true,
        models: [
          { id: "luna", displayName: "Luna", efforts: ["low", "high"] },
          { id: "sol", displayName: "Sol", efforts: ["high", "xhigh"] },
        ],
        effortLevels: ["low", "high", "xhigh"],
        permissionModes: ["auto-review", "danger-full-access"],
      }],
      preference: { model: "luna", effort: "low", permissionMode: "auto-review" },
      compatibleInstallations: 1,
    },
    {
      agentId: "claude-code",
      driver: "claude-code",
      context: { kind: "native" },
      name: "Claude Code",
      installations: [{
        runnerId: "fixture-runner",
        machineName: "Build Machine",
        online: true,
        models: [{ id: "opus", displayName: "Opus", efforts: ["high"] }],
        effortLevels: ["high"],
        permissionModes: ["auto", "plan"],
      }],
      compatibleInstallations: 1,
    },
    {
      // Nothing to choose: the row says Not Configurable instead of offering Edit… (#3024).
      agentId: "fixture-acp",
      driver: "acp",
      context: { kind: "native" },
      name: "Fixture ACP Agent",
      installations: [{
        runnerId: "fixture-runner",
        machineName: "Build Machine",
        online: true,
        models: [],
        effortLevels: [],
        permissionModes: [],
      }],
      compatibleInstallations: 1,
    },
  ],
};

/** What a save or reset leaves on the server, for the page's life, so the row reads it back. */
let harnessDefaultsState = structuredClone(harnessDefaultsView);

const antigravityDefaultsState: AgentHarnessDefaultsView = {
  defaults: [{
    agentId: "google-antigravity",
    driver: "acp",
    context: { kind: "native" },
    name: "Google Antigravity",
    installations: [{
      runnerId: "fixture-runner",
      machineName: "Build Machine",
      online: true,
      models: [
        { id: "fixture-pro", displayName: "Fixture Pro", efforts: ["low", "medium", "high", "xhigh"] },
        { id: "fixture-long", displayName: "Fixture Pro With a Deliberately Long Model Display Name (Experimental Preview)",
          efforts: ["low", "medium", "high", "xhigh"] },
        { id: "fixture-flash", displayName: "Fixture Flash", efforts: ["quick", "adaptive"] },
        { id: "fixture-unknown", displayName: "Fixture Experimental" },
      ],
      effortLevels: [],
      permissionModes: ["auto", ANTIGRAVITY_FULL_PERMISSIONS_MODE.id],
    }],
    preference: { model: "fixture-pro", effort: "high" },
    compatibleInstallations: 1,
  }],
};

const harnessDefaultsRepairedView = structuredClone(harnessDefaultsView);
harnessDefaultsRepairedView.defaults[0]!.installations[0]!.models = [
  { id: "luna", displayName: "Luna", efforts: ["low"] },
];
harnessDefaultsRepairedView.defaults[0]!.installations[0]!.effortLevels = ["low"];

/** Behavior › Evidence's preference, kept for the page's life so a saved change reads back. */
let artifactUploadPreference = "manual";
/** Behavior › Questions' preference, likewise kept for the page's life. */
let agentQuestionPreference = "structured";
/** Behavior › Composer's switch (#5537), likewise. `suggestions=save-fails` refuses each change and
 * `suggestions=unsupported` is a server without the setting. */
let promptSuggestionsEnabled = true;
const promptSuggestionsFixture = new URLSearchParams(window.location.search).get("suggestions");
// `suggestion-agents=<name>,<name>` lists these agents instead of the ones that ship suggestions.
const suggestionAgentsFixture = new URLSearchParams(window.location.search).get("suggestion-agents");
if (suggestionAgentsFixture !== null) {
  (promptSuggestionAgents as string[]).splice(0, promptSuggestionAgents.length, ...suggestionAgentsFixture.split(","));
}
/** Behavior › Voice Dictation: `dictation=key` starts with a personal key, `dictation=full` also with the longest settings. */
let dictation: DictationView = {
  settings: DEFAULT_DICTATION_SETTINGS,
  keys: { personal: false, organization: false, inUse: null },
  canManageOrganizationKey: true,
};
function setDictationKey(owner: DictationKeySource, saved: boolean): void {
  const keys = { ...dictation.keys, [owner]: saved };
  dictation = { ...dictation, keys: { ...keys, inUse: keys.personal ? "personal" : keys.organization ? "organization" : null } };
}
const dictationStart = new URLSearchParams(window.location.search).get("dictation");
if (dictationStart !== null) setDictationKey("personal", true);
if (dictationStart === "full") {
  dictation = {
    ...dictation,
    settings: {
      ...dictation.settings,
      transcriptionModel: `provider/${"long-model-name-".repeat(12)}`.slice(0, 200),
      vocabulary: Array.from({ length: 100 }, (_, index) => `Project Term ${index + 1}`),
    },
  };
}
/** What a save in Settings › Orchestrator stored, for as long as the page is open. */
let reviewsSaved: import("@wollipog/protocol").ReviewSettings | null = null;
let reviewsProjectSaved: import("@wollipog/protocol").ReviewSettings | null = null;
let orchestratorSaved: typeof DEFAULT_ORCHESTRATOR_DEFAULTS | null = null;

/**
 * Settings › Storage (#2777): `retention=off` starts with it off, `environment` with the host's
 * default in effect, `viewer` read-only. A save is kept for the page's life, so it reads back.
 */
const retentionMode = new URLSearchParams(window.location.search).get("retention");
let retentionState: Pick<ArchivedHistoryRetentionView, "retentionDays" | "source" | "prunesFrom"> = {
  retentionDays: retentionMode === "off" ? null : retentionMode === "environment" ? 180 : 90,
  source: retentionMode === "off" ? "default" : retentionMode === "environment" ? "environment" : "organization",
  prunesFrom: retentionMode === "off" ? null : Date.UTC(2026, 8, 2, 15, 0),
};
/** Fixed, not relative to the real clock, so captures stay stable. The panel compares it with
 * `Date.now()`: a spec asserting the schedule must pin the page clock before it, as
 * archived-history-retention.spec.ts does. */
const RETENTION_ARMED_AT = Date.UTC(2026, 9, 17, 9, 30);
/**
 * Settings › Orchestrator › Decision Model (#4101). `decision=chosen` stores an explicit agent,
 * `decision=viewer` reads it without owner or admin permission, and `decisionTest=fail` ends Test
 * Decision Model without a verdict. Otherwise the organization uses Automatic.
 */
const decisionMachines: DecisionModelSettingsView["machines"] = [{
  runnerId: "runner-studio",
  machineName: "Studio Workstation",
  harnesses: [{
    agentId: "claude-code", name: "Claude Code", driver: "claude-code", provider: "claude", billingSource: "subscription",
    models: [{ id: "haiku", displayName: "Haiku", efforts: ["low", "medium"] }, { id: "sonnet", displayName: "Sonnet", efforts: ["low", "medium", "high"] }],
  }],
}];
const decisionChosen: NonNullable<DecisionModelSettingsView["target"]> = {
  runnerId: "runner-studio", machineName: "Studio Workstation", agentId: "claude-code", harnessName: "Claude Code",
  driver: "claude-code", context: { kind: "native" }, provider: "claude", billingSource: "subscription",
  model: "haiku", modelName: "Haiku", effort: "low", available: true,
};
const decisionParam = new URLSearchParams(window.location.search).get("decision");
let decisionState: DecisionModelSettingsView = {
  source: decisionParam === "chosen" || decisionParam === "viewer" ? "organization" : "automatic",
  canManage: decisionParam !== "viewer",
  machines: decisionMachines,
  automaticPreference: ["haiku", "luna", "mini", "nano", "flash"],
  ...(decisionParam === "chosen" || decisionParam === "viewer" ? { target: decisionChosen } : {}),
};

function decisionModelResponse(path: string, init?: RequestInit): Response {
  const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
  if (path === "/api/decision-model/test") {
    const fail = new URLSearchParams(window.location.search).get("decisionTest") === "fail";
    const { verdict: _verdict, ...unanswered } = DECIDED;
    const result: DecisionModelTestResult = fail
      ? { latencyMs: 41_800, occurrence: { ...unanswered, state: "failed", failureClass: "rate_limited",
          attempts: [1, 2, 3].map((attempt) => ({ attempt, errorClass: "rate_limited" as const, latencyMs: 1_000 })) } }
      : { latencyMs: 3_200, occurrence: DECIDED };
    return json(result);
  }
  if (init?.method === "DELETE") {
    const { target: _target, ...rest } = decisionState;
    decisionState = { ...rest, source: "automatic" };
  } else if (init?.method === "PUT") {
    const body = JSON.parse(String(init.body)) as { model: string; effort: string };
    const model = decisionMachines[0]!.harnesses[0]!.models.find((candidate) => candidate.id === body.model)!;
    decisionState = { ...decisionState, source: "organization",
      target: { ...decisionChosen, model: model.id, modelName: model.displayName, effort: body.effort } };
  }
  return json(decisionState);
}

function retentionView(previewDays: number | null): ArchivedHistoryRetentionView {
  const counts = (days: number) => days >= 180 ? { sessions: 41, events: 182_340 } : { sessions: 128, events: 604_115 };
  return {
    ...retentionState,
    environmentDays: retentionMode === "environment" ? 180 : null,
    canManage: retentionMode !== "viewer",
    nextRunAt: Date.UTC(2026, 9, 16, 10, 0),
    eligible: retentionState.retentionDays === null ? { sessions: 0, events: 0 } : counts(retentionState.retentionDays),
    lastRun: retentionMode === "off" ? null : { finishedAt: Date.UTC(2026, 9, 16, 9, 0), sessions: 12, events: 58_204 },
    limits: ARCHIVED_HISTORY_RETENTION_LIMITS,
    ...(previewDays === null ? {} : { preview: { retentionDays: previewDays, eligible: counts(previewDays), prunesFrom: RETENTION_ARMED_AT } }),
  };
}

const harnessDefaultsTransport: ApiTransport = {
  instanceId: "settings-fixture",
  publicOrigin: window.location.origin,
  close() {},
  async request(path, init) {
    if (path === "/api/assistant-threads") return Response.json({ threads: [] });
    if (path === "/api/assistant-threads/defaults") return Response.json({
      harness: "claude-code",
      launchDefaults: { harness: "claude-code", providerAccount: null, model: null, effort: null },
      decisionDefault: null,
      harnesses: [
        { id: "claude-code", label: "Claude Code", available: true, driver: "claude-code", effortLevels: ["low", "medium", "high"],
          models: [{ id: "claude-opus-4-7", displayName: "Opus 4.7" }, { id: "claude-sonnet-4-6", displayName: "Sonnet 4.6" }] },
        { id: "codex", label: "Codex", available: true, driver: "codex-app-server", effortLevels: ["low", "medium", "high"],
          models: [{ id: "gpt-5.5", displayName: "GPT-5.5" }] },
      ],
    });
    if (path === "/api/assistant-threads/defaults/limits") return Response.json({ costUsd: 25, launchedSessions: 10 });
    if (path === "/api/assistant-connections") return Response.json({
      connections: [], installation: { id: "settings-fixture", name: "Home Studio", canRename: true },
      operations: [], projects: [],
    });
    // Behavior › Evidence (#3023). Unstubbed, the read fell through to the agent defaults below and
    // every Behavior capture showed a load failure. `artifact=save-fails` makes a change fail the way
    // a dropped connection does, for the danger notice and its Retry.
    // This row-geometry harness represents a server without guided setup; the dedicated
    // remote-access suite exercises the new group against a real control plane.
    if (path === "/api/remote-access") return new Response(null, { status: 404 });
    // Network › Installed App (#5404). Absent by default, as on a server that predates it, so every
    // other Network capture keeps its groups; `serverName=admin|viewer` shows it for that person.
    if (path === "/api/server-name") {
      const role = new URLSearchParams(window.location.search).get("serverName");
      if (role !== "admin" && role !== "viewer") return new Response(null, { status: 404 });
      const key = "fixture-server-name";
      if (init?.method === "PUT") {
        const { serverName } = JSON.parse(String(init.body)) as { serverName: string | null };
        sessionStorage.setItem(key, JSON.stringify(serverName));
      }
      const stored = sessionStorage.getItem(key);
      return Response.json({ serverName: stored === null ? "Studio" : JSON.parse(stored), canConfigure: role === "admin" });
    }
    if (path === "/api/artifact-upload-settings") {
      if (init?.method === "PUT") {
        if (new URLSearchParams(window.location.search).get("artifact") === "save-fails") throw new TypeError("Failed to fetch");
        artifactUploadPreference = (JSON.parse(String(init.body)) as { preference: string }).preference;
      }
      return Response.json({ preference: artifactUploadPreference });
    }
    if (path === "/api/dictation/models") {
      return Response.json({
        transcription: DICTATION_TRANSCRIPTION_MODELS.map((model) => ({ ...model, available: true })),
        cleanup: DICTATION_CLEANUP_MODELS.map((model, index) => ({ ...model, available: index !== 4 })),
      });
    }
    if (path === "/api/dictation/transcriptions") return Response.json({ text: "ask not what your country can do for you" });
    if (path === "/api/dictation/cleanups") return Response.json({ text: "Ask not what your country can do for you.".concat(dictationStart === "full" ? " Ask what you can do for your country.".repeat(8) : ""), cleaned: true });
    if (path.startsWith("/api/dictation/keys/")) {
      setDictationKey(path.endsWith("/organization") ? "organization" : "personal", init?.method === "PUT");
      return Response.json(dictation);
    }
    if (path === "/api/dictation") {
      if (init?.method === "PATCH") dictation = { ...dictation, settings: { ...dictation.settings, ...JSON.parse(String(init.body)) as Partial<DictationView["settings"]> } };
      return Response.json(dictation);
    }
    // Behavior › Questions (#5197): unstubbed, the read would fail like Evidence's once did.
    if (path === "/api/agent-question-settings") {
      if (init?.method === "PUT") agentQuestionPreference = (JSON.parse(String(init.body)) as { preference: string }).preference;
      return Response.json({ preference: agentQuestionPreference });
    }
    if (path === "/api/prompt-suggestion-settings") {
      if (promptSuggestionsFixture === "unsupported") return Response.json({ error: "not found" }, { status: 404 });
      if (init?.method === "PUT") {
        if (promptSuggestionsFixture === "save-fails") return Response.json({ error: "preference store is read-only" }, { status: 500 });
        promptSuggestionsEnabled = (JSON.parse(String(init.body)) as { enabled: boolean }).enabled;
      }
      return Response.json({ enabled: promptSuggestionsEnabled });
    }
    if (path.startsWith("/api/archived-history-retention")) {
      if (init?.method === "PUT") {
        const { retentionDays } = JSON.parse(String(init.body)) as { retentionDays: number | null };
        retentionState = {
          retentionDays,
          source: "organization",
          prunesFrom: retentionDays === null ? null
            : retentionState.retentionDays === null || retentionDays < retentionState.retentionDays ? RETENTION_ARMED_AT
            : retentionState.prunesFrom,
        };
      }
      const previewDays = new URL(path, window.location.origin).searchParams.get("previewDays");
      return Response.json(retentionView(previewDays === null ? null : Number(previewDays)));
    }
    if (path === "/api/instance") {
      return new Response(JSON.stringify({
        service: "wollipog-control-plane",
        instanceId: "00000000-0000-4000-8000-000000000000",
        displayName: "Settings Fixture",
        apiVersion: 1,
        appVersion: "0.27.0",
        capabilities: ["remote-instance-v1"],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    // Settings › Approvals: one starter turned on and the built-in tool policy (#2158).
    if (path === "/api/governance/policies") {
      return Response.json({ policies: [
        {
          policyId: "questions:review:fixture-user", name: "Review Sharing and Retries", effect: "allow", priority: 0,
          enabled: true, ownerUserId: "fixture-user", scope: { organizationId: "fixture-org" },
          questionRule: { starterCategory: "review", questionPattern: "*?", answer: { text: "Yes." } }, createdAt: 1, updatedAt: 2,
        },
        {
          policyId: "builtin:session-spawn-human-gate", name: "Review Agent-Created Sessions", effect: "ask",
          priority: -1_000_000, enabled: true, builtin: true, scope: { toolName: "wollipog.create_session" }, createdAt: 0, updatedAt: 0,
        },
      ] });
    }
    if (path === "/api/video-evidence/review-status") {
      // `video=status`: one machine in each live proof state and one that cannot host the reviewer;
      // `video=admins-only`: a member who is not an owner or admin. Otherwise an older server.
      const video = new URLSearchParams(window.location.search).get("video");
      if (video === "status") return Response.json(VIDEO_REVIEW_STATUS_FIXTURE);
      if (video === "admins-only") return Response.json({ error: "Owners and admins only." }, { status: 403 });
      return Response.json({ error: "Not Found" }, { status: 404 });
    }
    if (path === "/api/identity") return Response.json({ context: { userId: "fixture-user", organizationId: "fixture-org" } });
    if (path.startsWith("/api/review-settings")) {
      const projectId = new URL(path, window.location.origin).searchParams.get("projectId");
      if (init?.method === "PUT") {
        const settings = (JSON.parse(String(init.body)) as { settings: import("@wollipog/protocol").ReviewSettings | null }).settings;
        if (projectId) reviewsProjectSaved = settings; else reviewsSaved = settings;
      }
      const identity = (driver: "claude-code" | "codex-app-server") => ({ agentId: driver, driver, context: { kind: "native" as const } });
      return Response.json({ projectId, source: projectId && reviewsProjectSaved ? "project_override" : reviewsSaved ? "user_default" : "system_default",
        settings: (projectId ? reviewsProjectSaved : null) ?? reviewsSaved ?? { version: 1, roundBudget: 4, reviewers: [] },
        projects: [{ id: "project-demo", name: "Demo Project" }],
        implementers: [{ ...identity("claude-code"), name: "Claude Code" }, { ...identity("codex-app-server"), name: "Codex App Server" }],
        reviewers: ["claude-code", "codex"].map(harness => ({ harness, name: harness === "codex" ? "Codex" : "Claude Code", runnerId: "fixture", agentId: harness,
          capabilities: { models: [{ id: harness === "codex" ? "gpt-6.1-sol" : "claude-opus-5-5", displayName: harness === "codex" ? "GPT-6.1 Sol" : "Claude Opus 5.5", default: true, efforts: ["medium", "high"] }], effortLevels: ["medium", "high"], slashCommands: [], supportsImages: false, supportsApprovals: true } })),
      });
    }
    if (path === "/api/decision-model" || path === "/api/decision-model/test") {
      return decisionModelResponse(path, init);
    }
    if (path === "/api/orchestrator-settings") {
      const params = new URLSearchParams(window.location.search);
      const drifted = params.get("defaults") === "agent-repair";
      // `orchestrator=unavailable`: no connected machine reports child capabilities (#3026's warning);
      // `orchestrator=save-fails`: every save is refused, for the save bar's error state.
      // `orchestrator=machines`: two connected machines; the saved Claude Code combination runs on
      // only one, and its `opus` alias is a different model on each (#3248).
      // `orchestrator=saved-unavailable`: the saved child choices are ones no connected machine offers.
      const mode = params.get("orchestrator");
      if (init?.method === "PUT") {
        if (mode === "save-fails") {
          return new Response(JSON.stringify({ error: "Wollipog couldn't store your defaults. Try again in a moment." }),
            { status: 503, headers: { "content-type": "application/json" } });
        }
        orchestratorSaved = (JSON.parse(String(init.body)) as { defaults: typeof DEFAULT_ORCHESTRATOR_DEFAULTS }).defaults;
        if (params.get("fullControlFixture") === "1") {
          const writes: string[] = JSON.parse(document.documentElement.dataset.fullControlFixtureWrites ?? "[]");
          writes.push(String(init.body));
          document.documentElement.dataset.fullControlFixtureWrites = JSON.stringify(writes);
        }
      }
      const defaults = orchestratorSaved ? structuredClone(orchestratorSaved) : structuredClone(DEFAULT_ORCHESTRATOR_DEFAULTS);
      if (drifted) defaults.behavior.childModel = "retired-model";
      if (mode === "machines" && !orchestratorSaved) {
        defaults.behavior.childHarness = { agentId: "claude-code", driver: "claude-code", context: { kind: "native" } };
        defaults.behavior.childModel = "opus";
        defaults.behavior.childEffort = "max";
      }
      if (mode === "saved-unavailable") {
        if (!orchestratorSaved) defaults.behavior = structuredClone(UNAVAILABLE_CHILD_BEHAVIOR);
        return Response.json({ defaults, source: "user_default", capabilities: UNAVAILABLE_CHILD_CAPABILITIES });
      }
      if (mode === "machines") {
        const models = [
          { id: "opus", displayName: "Opus 5.5", efforts: ["high", "max"] },
          { id: "claude-opus-5-5", displayName: "Opus 5.5", efforts: ["high", "max"] },
          ...[
            ["5", "5"], ["4-8", "4.8"], ["4-7", "4.7"], ["4-6", "4.6"], ["4-5", "4.5"],
          ].map(([id, release]) => ({ id: "claude-opus-" + id, displayName: "Opus " + release, efforts: ["high", "max"] })),
          { id: "provider-new-model", displayName: "New Agentic Coding Model With a Very Long Name", efforts: ["high"] },
        ];
        return new Response(JSON.stringify({
          defaults,
          source: "user_default",
          capabilities: {
            harnesses: [{
              agentId: "claude-code", driver: "claude-code", context: { kind: "native" }, name: "Claude Code",
              models, effortLevels: ["high", "max"],
              supportedPairs: models.map((model) => ({ modelId: model.id, effortLevels: model.efforts })),
              installations: 2, machines: 2,
            }],
            models, effortLevels: ["high", "max"],
            installations: 2, compatibleInstallations: 1, status: "available",
            machineSupport: { supported: 1, total: 2, unsupportedMachines: ["Desktop"] },
            ...(defaults.behavior.childModel === "opus" ? { childModelDrift: {
              modelId: "opus",
              machines: [{ machineName: "Desktop", displayName: "Opus 5" }, { machineName: "Laptop", displayName: "Opus 5.5" }],
              pinned: [{ modelId: "claude-opus-5", displayName: "Opus 5" }],
            } } : {}),
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (mode === "unavailable") {
        return new Response(JSON.stringify({
          defaults,
          source: orchestratorSaved ? "user_default" : "system_default",
          capabilities: {
            harnesses: [], models: [], effortLevels: [], supportedPairs: [],
            installations: 0, compatibleInstallations: 0, status: "unavailable",
            reason: "No connected machine reports which models and efforts child agents can use. Connect a machine or update Wollipog on it in Connections, then try again.",
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({
        defaults,
        source: orchestratorSaved || drifted ? "user_default" : "system_default",
        ...(params.get("reviewPolicy") === "legacy" ? {} : { reviewPolicySupported: true }),
        ...(params.get("fullControlFixture") === "1" ? { controlModeSupported: true } : {}),
        capabilities: {
          reviewers: ["codex", "claude-code"].map(harness => ({ harness, name: harness === "codex" ? "Codex" : "Claude Code", runnerId: "fixture", agentId: harness,
            capabilities: { models: [{ id: harness === "codex" ? "gpt-6.1-sol" : "claude-opus-5-5", displayName: harness === "codex" ? "GPT-6.1 Sol" : "Claude Opus 5.5", default: true, efforts: ["medium", "high"] }], effortLevels: ["medium", "high"], slashCommands: [], supportsImages: false, supportsApprovals: true } })),
          harnesses: [{
            agentId: "codex-app-server",
            driver: "codex-app-server",
            context: { kind: "native" },
            name: "Codex App Server",
            models: [{ id: "gpt-5.6-sol", displayName: "GPT-5.6 Sol", efforts: ["low", "high"] }],
            effortLevels: ["low", "high"],
            supportedPairs: [{ modelId: "gpt-5.6-sol", effortLevels: ["low", "high"] }],
            installations: 1,
          }],
          models: [{ id: "gpt-5.6-sol", displayName: "GPT-5.6 Sol", efforts: ["low", "high"] }],
          effortLevels: ["low", "high"],
          installations: 1,
          compatibleInstallations: drifted ? 0 : 1,
          status: drifted ? "unavailable" : "available",
          ...(drifted ? { reason: "No connected machine supports this Child Harness, Child Model and Child Effort together. Choose Automatic or another combination." } : {}),
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const mode = new URLSearchParams(window.location.search).get("defaults");
    if (mode === "agent-missing") {
      return new Response(JSON.stringify({ error: "Not Found" }), {
        status: 404,
        statusText: "Not Found",
        headers: { "content-type": "application/json" },
      });
    }
    // `agent-loading` never answers, for the skeleton rows; `agent-empty` has no agents.
    if (mode === "agent-loading") return new Promise<Response>(() => undefined);
    if (mode === "agent-empty") return Response.json({ defaults: [] });
    const method = init?.method ?? "GET";
    if (mode === "agent-antigravity") {
      const option = structuredClone(antigravityDefaultsState.defaults[0]!);
      const storageKey = "fixture-antigravity-harness-default";
      if (method === "PUT") {
        const request = JSON.parse(String(init?.body)) as { config: AgentHarnessDefaultConfig };
        sessionStorage.setItem(storageKey, JSON.stringify(request.config));
      }
      if (method === "DELETE") sessionStorage.setItem(storageKey, "null");
      const saved = sessionStorage.getItem(storageKey);
      if (saved) option.preference = JSON.parse(saved) ?? undefined;
      if (window.location.hash === "#legacy") {
        option.installations[0]!.permissionModes = ["auto"];
        if (option.preference?.permissionMode === ANTIGRAVITY_FULL_PERMISSIONS_MODE.id) option.compatibleInstallations = 0;
      }
      return Response.json({ defaults: [option] });
    }
    if (method !== "GET") {
      // `agent-save-fails` refuses a save the way an overloaded server does.
      if (mode === "agent-save-fails") {
        return Response.json({ error: "agent harness default update failed: database is locked" }, { status: 503 });
      }
      const request = JSON.parse(String(init?.body ?? "{}")) as { agentId: string; config?: AgentHarnessDefaultConfig };
      harnessDefaultsState = structuredClone(harnessDefaultsState);
      for (const option of harnessDefaultsState.defaults) {
        if (option.agentId !== request.agentId) continue;
        if (method === "PUT" && request.config) option.preference = request.config;
        else delete option.preference;
      }
    }
    const body = mode === "agent-repair" && window.location.hash === "#repair"
      ? harnessDefaultsRepairedView
      : harnessDefaultsState;
    if (mode === "agent-managed" || mode === "agent-managed-skew") {
      const view = structuredClone(body);
      const option = view.defaults[0];
      const installation = option?.installations[0];
      if (installation) {
        const models = [
          { id: "gpt-6.2-sol", displayName: "GPT-6.2 Sol", efforts: ["high"] },
          { id: "gpt-6.1-sol", displayName: "GPT-6.1 Sol", efforts: ["high"] },
        ];
        installation.models.push(...models, ...managedModelChoices("codex-app-server", { models, modelSource: "live" }));
        if (option && mode === "agent-managed-skew") {
          const older = models.slice(1);
          const machineNames = ["Laptop", "Design Workstation", "Mobile Testing Machine", "Backend Build Machine",
            "Integration Test Workstation", "Remote Development Machine", "Release Validation Machine"];
          option.installations.push(...machineNames.map((machineName, index) => ({
            ...installation,
            runnerId: `fixture-machine-${index}`,
            machineName,
            models: [...older, ...managedModelChoices("codex-app-server", { models: older, modelSource: "live" })],
          })));
          if (option.preference?.model === "wollipog:latest:sol") option.compatibleInstallations = option.installations.length;
        }
      }
      return Response.json(view);
    }
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  },
};
const harnessDefaultsApi = createApiClient(harnessDefaultsTransport);

const DAY_MS = 24 * 60 * 60 * 1000;
/** Fixed dates, so every capture reads the same. */
const VIDEO_REVIEW_STATUS_FIXTURE: VideoReviewSettingsStatus = {
  readiness: { available: true },
  reviewer: { driver: "claude-code", model: "claude-opus-5-5", effort: "high" },
  mediaTypes: ["video/mp4", "video/webm"],
  machines: [
    { runnerId: "studio", machineName: "Studio Workstation", agentId: "claude", gap: null,
      proof: { state: "certified", proofId: "video_live_proof_1", validatedAt: Date.UTC(2026, 9, 1, 12), expiresAt: Date.UTC(2026, 9, 1, 12) + 30 * DAY_MS } },
    { runnerId: "laptop", machineName: "Travel Laptop", agentId: "claude", gap: null,
      proof: { state: "expired", proofId: "video_live_proof_2", expiresAt: Date.UTC(2026, 8, 14, 12) } },
    { runnerId: "build", machineName: "Build Server", agentId: "claude", gap: null, proof: { state: "revoked", proofId: "video_live_proof_3" } },
    { runnerId: "spare", machineName: "Spare Mac mini", agentId: "claude", gap: null, proof: { state: "missing" } },
    { runnerId: "codex", machineName: "Codex Host", agentId: null, proof: null,
      gap: { code: "no_claude_code_agent", reason: "This machine has no native Claude Code agent, the only harness that can host the media-only reviewer." } },
    { runnerId: "old", machineName: "Old Desktop", agentId: "claude", proof: null,
      gap: { code: "no_attestation", reason: "Its Claude Code agent has no media-only reviewer attestation. Install the pinned Claude Code CLI, provision the dedicated reviewer API key and restart the runner." } },
  ],
};

function Harness() {
  const params = new URLSearchParams(window.location.search);
  // Selected by query string rather than by a control on the page: a control would sit inside the
  // hierarchy under test, and a reload per variant guarantees a clean, settled paint.
  const theme = params.get("theme") === "light" ? "light" : "dark";
  const requested = params.get("state") as State | null;
  const state: State = requested && STATES.includes(requested) ? requested : "rest";
  const askedFor = params.get("topology") as Topology | null;
  const topology: Topology = askedFor && TOPOLOGIES.includes(askedFor) ? askedFor : "full";
  const requestedSection = params.get("section") as SettingsSection | null;
  const showAgentDefaults = ["agent", "agent-missing", "agent-repair", "agent-loading", "agent-empty", "agent-save-fails", "agent-managed", "agent-managed-skew", "agent-antigravity"]
    .includes(params.get("defaults") ?? "");
  // #1646's and #3028's desktop update states; absent, the About panel renders as it does in a browser.
  const requestedUpdates = params.get("updates");
  const update = isAboutUpdateState(requestedUpdates) ? aboutUpdateFixture(requestedUpdates) : undefined;
  // `route` drives the frame itself (#3018): parsed as the shell parses the address, with links and
  // Back pushing the next one, so a phone's index and its section pages are real routes. Without
  // it, `section` picks a section directly.
  const [route, setRoute] = React.useState(() => params.get("route"));
  const routeRef = React.useRef(route);
  routeRef.current = route;
  // Entries carry their positions as the app's own navigation writes them, so Back and Forward are
  // held exactly as the store holds them (#3218).
  const [positions] = React.useState(() => {
    const recorded = new HistoryPositions(window.history);
    recorded.adopt();
    return recorded;
  });
  React.useEffect(() => {
    const onPop = () => {
      const move = positions.arrive();
      if (!move) return;
      const next = new URLSearchParams(window.location.search).get("route");
      if (next !== routeRef.current && move.traversal && interceptTraversal(move.traversal)) return;
      setRoute(next);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [positions]);
  const routed = route === null ? null : viewFromPath(route);
  const navigate = (view: View) => {
    // As the store's navigate does: an editor with unsaved changes asks first (#3026).
    if (interceptLeave(() => navigate(view))) return;
    const next = new URLSearchParams(window.location.search);
    next.set("route", viewPath(view));
    positions.push(`?${next}`);
    setRoute(viewPath(view));
  };
  const section: SettingsSection | undefined = routed?.name === "settings"
    ? routed.section
    : SETTINGS_SECTIONS.some((entry) => entry.id === requestedSection) ? requestedSection! : "appearance";
  // Notifications where the browser refuses alerts, or where neither kind can work (#3022).
  const alerts = params.get("alerts");
  // A failed Tailnet change: the error takes the row description's place (Settings › Network).
  const tailnetError = params.get("tailnet-error") === "1"
    ? "Tailscale refused the change. Check that the Tailscale app is running, then try again."
    : null;
  const askedTailnet = params.get("tailnet") as TailnetState | null;
  const tailnetState = askedTailnet && TAILNET_STATES.includes(askedTailnet) ? askedTailnet : null;
  // `multi` is the desktop app with more than one instance allowed, where Manage Instances shows.
  const instances = params.get("instances") === "multi" ? desktopInstances : browserInstanceManager;
  const schemes = params.get("copy") === "long"
    ? COLOR_SCHEMES.map((option) => ({
      ...option,
      description: `${option.description} — localized preview copy`,
    }))
    : COLOR_SCHEMES;
  document.documentElement.setAttribute("data-theme", theme);
  const kinds = params.get("view") === "kinds";
  const numbers = params.get("view") === "numbers";
  const groupWidth = Number(params.get("group-width")) || null;

  const disabled = state === "disabled";
  const busy = state === "busy-on" || state === "busy-off";
  // The confirmed value, which is what a busy row must keep showing. Both directions are rendered
  // because they fail differently: announcing ON early is a lie about a subscription that does not
  // exist yet, announcing OFF early is a lie about one that is still live.
  const pushChecked = state === "busy-on" ? true : state === "busy-off" ? false : true;

  /*
   * The palette, as the shell actually renders it: committed unless something is being browsed.
   *
   * `onSchemePreview` was a no-op here, which made the one thing about this control that can leave
   * the WHOLE PAGE wrong invisible to every browser test — a dismissal that forgot to withdraw its
   * preview looked identical to one that did, because nothing was ever applied. The same
   * `applySchemeToDocument` the provider calls, so a stale palette is a stale `data-scheme` a test
   * can read, and the commit path moves the same attribute. Storage is deliberately not touched:
   * this fixture is about what the document shows.
   */
  const [scheme, setScheme] = React.useState<ColorScheme>("wollipog");
  const [previewScheme, setPreviewScheme] = React.useState<ColorScheme | null>(null);
  const [tailnetRetry, setTailnetRetry] = React.useState<TailnetRetryPhase>("failed");
  React.useEffect(() => {
    window.settleTailnetWrite = (saved) => setTailnetRetry(saved ? "saved" : "failed");
    return () => { delete window.settleTailnetWrite; };
  }, []);
  React.useLayoutEffect(() => {
    applySchemeToDocument(document, previewScheme ?? scheme);
  }, [previewScheme, scheme]);

  // Production's structure above the view: `.app` > `main.main` > `.main-body`. A rule scoped to
  // `.app > .main .settings-view` would break the real page while never matching a fixture rooted
  // at #root, which is the class of miss every earlier round of this file was fixing. Settings draws
  // its own page header (#1801), so there is no app-level top bar above it.
  return (
    <InstancesContextProvider value={instances}>
    <div className="app">
      <main className="main">
        <div className="main-body">
          <SettingsView
            section={section}
            onNavigate={navigate}
            panels={numbers ? Object.fromEntries(SETTINGS_SECTIONS.map((entry) => [entry.id, <NumberFields />])) as Record<SettingsSection, React.ReactNode>
              : kinds ? Object.fromEntries(SETTINGS_SECTIONS.map((entry) => [entry.id, groupWidth
              ? <div className="settings-panel" style={{ width: groupWidth }}><RowKinds /></div>
              : <RowKinds />])) as Record<SettingsSection, React.ReactNode> : {
              appearance: (
                <>
                <AppearancePanel
                  options={THEME_OPTIONS}
                  value="system"
                  disabled={disabled}
                  // A reason, because the disabled state is rendered here to be MEASURED: a faded
                  // group with nothing to say for itself is the state §11.3 forbids, and a harness
                  // that never passes one cannot tell whether the plumbing reaches the group.
                  disabledReason="Managed by your workspace administrator."
                  onChange={() => undefined}
                  schemes={schemes}
                  scheme={scheme}
                  onSchemeChange={(value) => setScheme(parseColorScheme(value))}
                  onSchemePreview={(value) => setPreviewScheme(value === null ? null : parseColorScheme(value))}
                  resolvedTheme={theme}
                  densities={DENSITY_OPTIONS}
                  density="compact"
                  onDensityChange={() => undefined}
                />
                {/* With the rail editor after it, as the shell composes the section. */}
                <NavigationRailPanel />
                </>
              ),
              // The PRODUCTION panel, given injected state. The fixture used to copy two SwitchRows
              // that looked like its rows, and a copy is a second description of the topology —
              // the exact drift this file was rebuilt to remove, one level down.
              notifications: (
                <NotificationsPanel
                  notify={{
                    supported: alerts !== "unavailable",
                    on: false,
                    permission: alerts === "blocked" ? "denied" : "default",
                    toggle: () => undefined,
                    recheck: () => undefined,
                  }}
                  push={topology === "full" && alerts !== "unavailable"
                    ? { state: busy ? "busy" : "on", confirmed: pushChecked, toggle: async () => undefined }
                    : { state: "unavailable", confirmed: false, toggle: async () => undefined }}
                  disabled={disabled}
                />
              ),
              // Both slots are always filled, as the shell fills them; the fixture rows stand in for
              // panels that need a control plane.
              behavior: (
                <ApiProvider client={harnessDefaultsApi}>
                  <BehaviorPanel
                    agentHarnessDefaults={showAgentDefaults ? <AgentDefaultsPanel onOpenConnections={() => undefined} /> : (
                      <SettingsGroup title="Agent Defaults" scope="Your Account">
                        <StaticRow
                          title="Default Models, Efforts, and Permissions"
                          description="The visual fixture does not load agent defaults."
                        />
                      </SettingsGroup>
                    )}
                    sessionNaming={(
                      <SettingsGroup title="Session Titles" scope="This Organization">
                        <StaticRow title="Title Source" description="The visual fixture does not connect to a control plane." />
                      </SettingsGroup>
                    )}
                    onOpenShortcuts={() => undefined}
                  />
                </ApiProvider>
              ),
              approvals: (
                <ApiProvider client={harnessDefaultsApi}>
                  <ApprovalsPanel policyId={routed?.name === "settings" ? routed.policyId : undefined} />
                </ApiProvider>
              ),
              // With the confirmation provider its leave prompt opens in, as the shell has.
              reviews: <FeedbackProvider><ApiProvider client={harnessDefaultsApi}><ReviewSettingsPanel /></ApiProvider></FeedbackProvider>,
              orchestrator: (
                <FeedbackProvider>
                  <ApiProvider client={harnessDefaultsApi}><OrchestratorSettingsPanel /><DecisionModelPanel /></ApiProvider>
                </FeedbackProvider>
              ),
              assistant: <FeedbackProvider><ApiProvider client={harnessDefaultsApi}>
                <AssistantThreadDefaultsPanel />
                <AssistantDelegationPanel />
                <AssistantConnectionsGroup onNavigate={navigate} />
              </ApiProvider></FeedbackProvider>,
              network: (
                <ApiProvider client={harnessDefaultsApi}><NetworkPanel
                  tailnet={tailnetState === "write-retry" ? {
                    ...tailnetFixture(tailnetRetry === "failed" ? "write-failed" : tailnetRetry === "saved" ? "on" : "off"),
                    busy: tailnetRetry === "saving",
                    retry: () => setTailnetRetry("saving"),
                  } : tailnetState ? tailnetFixture(tailnetState) : {
                    // `managed: false` is how production reaches a DISABLED tailnet switch: another
                    // Wollipog server is using the port, so the row renders and cannot be operated.
                    // `minimal` is Tailscale missing, the other disabled form.
                    status: topology === "full"
                      ? { available: true, enabled: true, managed: !disabled }
                      : { available: false, enabled: false, managed: true },
                    loading: false,
                    desktop: true,
                    busy,
                    error: tailnetError,
                    toggle: () => undefined,
                    retry: () => undefined,
                  }}
                  onNavigate={navigate}
                /></ApiProvider>
              ),
              storage: (
                <FeedbackProvider>
                  <ApiProvider client={harnessDefaultsApi}><ArchivedHistoryRetentionPanel /></ApiProvider>
                </FeedbackProvider>
              ),
              about: <ApiProvider client={harnessDefaultsApi}><AboutPanel update={update} /></ApiProvider>,
            }}
          />
        </div>
      </main>
    </div>
    </InstancesContextProvider>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
