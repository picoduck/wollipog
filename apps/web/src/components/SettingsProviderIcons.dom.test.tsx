import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import {
  DEFAULT_REVIEW_SETTINGS,
  type AgentHarnessDefaultsView,
  type DecisionModelSettingsView,
  type ProviderLoginView,
  type ReviewSettingsView,
  type RunnerView,
  type SessionNamingSettingsView,
  type SubscriptionUsageResponse,
} from "@wollipog/protocol";
import { api, type ApiClient } from "../api.js";
import { ApiProvider } from "../api-context.js";
import { installDomTestCleanup } from "../dom-test-cleanup.js";
import { AgentDefaultsPanel } from "./AgentDefaultsPanel.js";
import { agentProvider } from "./AgentIcon.js";
import { DecisionModelPanel } from "./DecisionModelPanel.js";
import { FeedbackProvider } from "./FeedbackProvider.js";
import { HarnessTargetDialog } from "./HarnessTargetDialog.js";
import { MachineSettingsDialog } from "./MachineSettingsDialog.js";
import { OrchestratorReviewFields } from "./OrchestratorReviewFields.js";
import { ProviderAccountsSection } from "./ProviderAccountsSection.js";
import { ProviderLoginCard } from "./ProviderLoginCard.js";
import { ReviewSettingsPanel } from "./ReviewSettingsPanel.js";
import { SessionTitlesPanel } from "./SessionTitlesPanel.js";
import { UsageView } from "./UsageView.js";

const domWindow = new Window({ url: "http://localhost/settings/behavior" });
installDomTestCleanup(domWindow);
const previous = new Map<string, unknown>();
const globals = {
  window: domWindow,
  document: domWindow.document,
  navigator: domWindow.navigator,
  localStorage: domWindow.localStorage,
  HTMLElement: domWindow.HTMLElement,
  HTMLButtonElement: domWindow.HTMLButtonElement,
  HTMLInputElement: domWindow.HTMLInputElement,
  Element: domWindow.Element,
  Node: domWindow.Node,
  Event: domWindow.Event,
  MouseEvent: domWindow.MouseEvent,
  KeyboardEvent: domWindow.KeyboardEvent,
  getComputedStyle: domWindow.getComputedStyle.bind(domWindow),
  requestAnimationFrame: domWindow.requestAnimationFrame.bind(domWindow),
  cancelAnimationFrame: domWindow.cancelAnimationFrame.bind(domWindow),
  React,
  IS_REACT_ACT_ENVIRONMENT: true,
};

before(() => {
  for (const [name, value] of Object.entries(globals)) {
    previous.set(name, (globalThis as Record<string, unknown>)[name]);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
});

after(() => {
  for (const [name, value] of previous) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
});

async function mount(node: React.ReactElement, client: Partial<ApiClient> = {}) {
  const full = {
    ...api,
    usage: () => new Promise(() => undefined),
    usageDailyBudget: async () => ({ dailyBudget: { perUserUsd: null, updatedAt: null } }),
    usageUsers: async () => ({ users: [] }),
    subscriptionUsage: async () => ({ sources: [], staleAfterMs: 600_000, generatedAt: Date.now() }),
    ...client,
  } as unknown as ApiClient;
  const container = domWindow.document.createElement("div") as unknown as HTMLDivElement;
  domWindow.document.body.append(container as never);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ApiProvider client={full}>
        <FeedbackProvider>{node}</FeedbackProvider>
      </ApiProvider>,
    );
  });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  return {
    container,
    unmount: async () => { await act(async () => root.unmount()); container.remove(); },
  };
}

test("agentProvider resolves explicit provider hints and Google Antigravity names", () => {
  assert.equal(agentProvider(undefined, undefined, "codex"), "openai");
  assert.equal(agentProvider(undefined, undefined, "claude"), "anthropic");
  assert.equal(agentProvider(undefined, undefined, "antigravity"), "google");
  assert.equal(agentProvider("acp", "Antigravity"), "google");
  assert.equal(agentProvider("acp", "Google Antigravity"), "google");
  assert.equal(agentProvider("acp", "Custom Tool"), "other");
});

test("Agent Defaults renders decorative provider icons beside each agent row and in the edit modal", async () => {
  const defaultsView: AgentHarnessDefaultsView = {
    defaults: [
      {
        agentId: "codex",
        driver: "codex-app-server",
        context: { kind: "native" },
        name: "Codex App Server",
        installations: [{
          runnerId: "r1",
          machineName: "Box",
          online: true,
          models: [{ id: "gpt-5", displayName: "GPT-5", efforts: ["high"] }],
          effortLevels: ["high"],
          permissionModes: ["auto-review"],
        }],
        compatibleInstallations: 1,
      },
      {
        agentId: "google-antigravity",
        driver: "acp",
        context: { kind: "native" },
        name: "Google Antigravity",
        installations: [{
          runnerId: "r1",
          machineName: "Box",
          online: true,
          models: [],
          effortLevels: [],
          permissionModes: [],
        }],
        compatibleInstallations: 1,
      },
    ],
  };
  const view = await mount(<AgentDefaultsPanel />, {
    agentHarnessDefaults: async () => defaultsView,
  });
  try {
    assert.ok(view.container.querySelector(".setting-row-icon svg.agent-openai[aria-hidden='true']"));
    assert.ok(view.container.querySelector(".setting-row-icon svg.agent-google[aria-hidden='true']"));

    const editButton = [...view.container.querySelectorAll("button")].find((b) => b.textContent?.includes("Edit…"))!;
    await act(async () => { editButton.click(); });
    const modalIcon = domWindow.document.querySelector(".modal-title-icon svg.agent-openai[aria-hidden='true']");
    assert.ok(modalIcon);
  } finally {
    await view.unmount();
  }
});

test("Review Settings and Orchestrator Review Fields render provider icons on headings and harness selects", async () => {
  const reviewView: ReviewSettingsView = {
    settings: DEFAULT_REVIEW_SETTINGS,
    source: "system_default",
    projectId: null,
    projects: [],
    implementers: [
      { agentId: "claude-code", driver: "claude-code", context: { kind: "native" }, name: "Claude Code" },
    ],
    reviewers: [
      {
        harness: "codex",
        name: "Codex",
        runnerId: "r1",
        agentId: "codex",
        capabilities: {
          models: [{ id: "gpt-5", displayName: "GPT-5", efforts: ["high"] }],
          effortLevels: ["high"],
          slashCommands: [],
          supportsImages: false,
          supportsApprovals: false,
        },
      },
    ],
  };
  const review = await mount(<ReviewSettingsPanel />, {
    reviewSettings: async () => reviewView,
  });
  try {
    assert.ok(review.container.querySelector(".settings-group-icon svg.agent-anthropic[aria-hidden='true']"));
    assert.ok(review.container.querySelector(".ui-select-trigger svg.agent-openai[aria-hidden='true']"));
  } finally {
    await review.unmount();
  }

  const orch = await mount(
    <OrchestratorReviewFields
      value={{ reviewHarness: "codex", reviewModel: null, reviewEffort: null, reviewRoundBudget: null }}
      reviewers={reviewView.reviewers}
      onChange={() => undefined}
    />,
  );
  try {
    assert.ok(orch.container.querySelector(".ui-select-trigger svg.agent-openai[aria-hidden='true']"));
  } finally {
    await orch.unmount();
  }
});

test("Session Titles, Decision Model, and HarnessTargetDialog render provider icons", async () => {
  const naming: SessionNamingSettingsView = {
    source: "organization",
    mode: "session_agent_account",
    effectiveMode: "session_agent_account",
    canManage: true,
    modes: {
      prompt_text_only: { available: true },
      session_agent_account: { available: true },
      custom_model_endpoint: { available: false },
    },
    harnessTarget: {
      runnerId: "r1",
      machineName: "Box",
      agentId: "claude-code",
      harnessName: "Claude Code",
      driver: "claude-code",
      provider: "claude",
      billingSource: "subscription",
      model: "claude-haiku",
      modelName: "Claude Haiku",
      effort: "low",
      available: true,
    },
    harnessMachines: [{
      runnerId: "r1",
      machineName: "Box",
      harnesses: [{
        agentId: "claude-code",
        name: "Claude Code",
        driver: "claude-code",
        provider: "claude",
        billingSource: "subscription",
        models: [{ id: "claude-haiku", displayName: "Claude Haiku", efforts: ["low"] }],
      }],
    }],
  };
  const titles = await mount(<SessionTitlesPanel />, {
    sessionNamingSettings: async () => naming,
  });
  try {
    assert.ok(titles.container.querySelector(".setting-row-icon svg.agent-anthropic[aria-hidden='true']"));
  } finally {
    await titles.unmount();
  }

  const decision: DecisionModelSettingsView = {
    source: "organization",
    canManage: true,
    automaticPreference: ["codex"],
    target: {
      runnerId: "r1",
      machineName: "Box",
      agentId: "codex",
      harnessName: "Codex",
      driver: "codex-app-server",
      model: "gpt-5-mini",
      modelName: "GPT-5 Mini",
      effort: "low",
      available: true,
    },
    machines: naming.harnessMachines!,
  };
  const decisions = await mount(<DecisionModelPanel />, {
    decisionModelSettings: async () => decision,
  });
  try {
    assert.ok(decisions.container.querySelector(".setting-row-icon svg.agent-openai[aria-hidden='true']"));
  } finally {
    await decisions.unmount();
  }

  const dialog = await mount(
    <HarnessTargetDialog
      title="Agent for Titles"
      description="Pick an agent."
      machineHelper="Machine helper."
      progress="Saving…"
      failureSentence="Failed."
      machines={naming.harnessMachines!}
      selection={{ runnerId: "r1", agentId: "claude-code", model: "claude-haiku", effort: "low" }}
      onSave={async () => undefined}
      onClose={() => undefined}
    />,
  );
  try {
    assert.ok(domWindow.document.querySelector(".ui-select-trigger svg.agent-anthropic[aria-hidden='true']"));
  } finally {
    await dialog.unmount();
  }
});

test("Provider Accounts, Provider Login Card, Machine Settings, and Subscriptions render provider icons", async () => {
  const runner: RunnerView = {
    runnerId: "r1",
    hostname: "host",
    os: "linux",
    version: "1",
    status: "online",
    connectedAt: Date.now(),
    lastSeen: Date.now(),
    workspaces: [],
    protocolVersion: 500,
    canManage: true,
    agents: [
      {
        id: "codex-1",
        name: "Codex",
        command: "codex",
        args: [],
        env: {},
        driver: "codex-app-server",
        available: true,
        installation: { id: "i1", path: "/usr/bin/codex", via: "path" },
      },
      {
        id: "codex-2",
        name: "Codex",
        command: "codex",
        args: [],
        env: {},
        driver: "codex-app-server",
        available: true,
        installation: { id: "i2", path: "/opt/codex", via: "path" },
      },
      {
        id: "custom-tool",
        name: "Custom Tool",
        command: "custom-tool",
        args: [],
        env: {},
        driver: "acp",
        available: true,
      },
    ],
    executionTargets: [
      {
        id: "t-claude",
        name: "Claude Sandbox",
        adapter: "container",
        harnessInstallations: [
          { id: "ti-1", agentId: "codex-1", path: "/usr/bin/codex", available: true },
        ],
      },
      {
        id: "t-google",
        name: "Google Sandbox",
        adapter: "container",
        harnessInstallations: [
          { id: "ti-2", agentId: "custom-tool", path: "/usr/bin/custom-tool", available: true },
        ],
      },
    ] as unknown as RunnerView["executionTargets"],
    providerAccounts: [
      { id: "a1", label: "Work", provider: "claude", authStatus: "authenticated" },
      { id: "a2", label: "Personal", provider: "codex", authStatus: "authenticated" },
    ],
  } as RunnerView;

  const accounts = await mount(<ProviderAccountsSection runner={runner} online canManageProfiles />);
  try {
    assert.ok(accounts.container.querySelector(".provider-settings-heading h4 svg.agent-anthropic[aria-hidden='true']"));
    assert.ok(accounts.container.querySelector(".provider-settings-heading h4 svg.agent-openai[aria-hidden='true']"));
  } finally {
    await accounts.unmount();
  }

  const login: ProviderLoginView = {
    operationId: "op1",
    accountId: "a1",
    label: "Work",
    provider: "codex",
    status: "waiting_for_provider",
    startedAt: 1,
  };
  const loginCard = await mount(<ProviderLoginCard runnerId="r1" login={login} />);
  try {
    assert.ok(loginCard.container.querySelector(".signin-head-sub svg.agent-openai[aria-hidden='true']"));
  } finally {
    await loginCard.unmount();
  }

  const machineSettings = await mount(
    <MachineSettingsDialog
      runner={runner}
      canManageMachines
      onClose={() => undefined}
      onDelete={async () => undefined}
    />,
  );
  try {
    const labels = [...domWindow.document.querySelectorAll(".machine-installation-group-label")];
    const codexTarget = labels.find((el) => el.textContent === "Codex in Claude Sandbox");
    const customTarget = labels.find((el) => el.textContent === "Custom Tool in Google Sandbox");
    assert.ok(codexTarget?.querySelector("svg.agent-openai[aria-hidden='true']"));
    assert.ok(customTarget?.querySelector("svg.agent-other[aria-hidden='true']"));
  } finally {
    await machineSettings.unmount();
  }

  const now = Date.now();
  const subResponse: SubscriptionUsageResponse = {
    staleAfterMs: 600_000,
    generatedAt: now,
    sources: [
      {
        sourceId: "1".repeat(32),
        runnerId: "r1",
        runnerName: "Box",
        runnerStatus: "online",
        agentId: "google-antigravity",
        agentName: "Google Antigravity",
        provider: "antigravity",
        plan: "ultra",
        state: "available",
        freshness: "fresh",
        fetchedAt: now,
        buckets: [{ id: "five_hour", label: "Five-Hour Window", remainingPercent: 100, usedPercent: 0, status: "available" }],
      },
      {
        sourceId: "2".repeat(32),
        runnerId: "r1",
        runnerName: "Box",
        runnerStatus: "online",
        agentId: "claude-code",
        agentName: "Claude Code",
        provider: "claude",
        providerAccountId: "a1",
        accountLabel: "Work",
        plan: "max",
        state: "available",
        freshness: "fresh",
        fetchedAt: now,
        buckets: [],
      },
    ],
  };
  const subs = await mount(<UsageView />, {
    subscriptionUsage: async () => subResponse,
  });
  try {
    assert.ok(subs.container.querySelector(".subscription-plan-heading svg.agent-google[aria-hidden='true']"));
    assert.ok(subs.container.querySelector(".subscription-unavailable-name svg.agent-anthropic[aria-hidden='true']"));
  } finally {
    await subs.unmount();
  }
});
