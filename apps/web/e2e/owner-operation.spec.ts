import { expect, test } from "@playwright/test";
import { operationCard } from "../../control-plane/src/owner-operations.js";
import { expectAssistantControlLayout } from "./assistant-control-layout.js";
import { expectFullyInViewport, expectNoHorizontalOverflow, expectTextContrast, expectWithinWidth } from "./layout-invariants.js";

const states = ["before", "script", "check", "install", "policy", "recovery", "denied", "success"] as const;
type State = typeof states[number];

function fixture(state: State, stress: boolean) {
  const messages = ["Check one pinned host and keep the other work moving.", {
    before: "Full Control declined the request. No owner decision was created.",
    script: "The Orchestrator submitted a script for owner approval.",
    check: "The owner can review a single SSH check. Other tasks are continuing.",
    install: "Installation needs its own approval.",
    policy: "Changing the policy for the existing service identity requires separate approval.",
    recovery: "The result is uncertain. Another attempt is blocked until reconciliation.",
    denied: "The owner declined the operation. Nothing ran.",
    success: "The SSH check succeeded once. No host output was returned.",
  }[state]];
  const active = !["before", "denied", "success"].includes(state);
  const pending = Array.from({ length: active ? stress ? 8 : 1 : 0 }, (_, i) => {
    const host = (stress ? "long-hostname-for-the-preconfigured-service-environment-" : "node-") + i + ".example.invalid";
    const occurrenceId = "workflow_" + i;
    const snapshot = operationCard({
      slot: i + 1, host, account: "worker", identity: "SHA256:" + "X".repeat(43), hostPin: "SHA256:" + "Y".repeat(43),
      ownerId: "owner", boundaryRevision: 1, output: "exit_status_only", expiresAt: Date.now() + 600_000,
      kind: state === "check" ? "ssh_preflight" : state === "policy" ? "apply_policy" : "install_service",
      ...(state === "script" ? { administration: {
        sessionId: "s_root", delegate: "s_child", repository: "team/repo",
        target: { runnerId: "runner-main", host, port: 22, account: "worker", service: "monitor", identityKey: "", hostKey: "", access: "script" as const },
        plan: { mode: "script" as const, sudo: false, effects: "Update monitoring.", risks: "Temporary downtime.",
          script: "printf '%s\\n' active > monitor.conf\ncat monitor.conf", verification: "Read back the value.", rollback: "Restore the backup." },
      }, kind: "runner_ssh" as const, output: "diagnostics" as const } : {}),
      command: state === "script" ? "/bin/sh -se" : state === "check" ? "true" : `wollipog-service ${state === "policy" ? "apply-policy" : "install"} bridge existing ${"a".repeat(64)}`,
      ...(state === "recovery" ? { reconcile: "workflow_" + "f".repeat(32) } : {}),
    });
    return { occurrenceId, requestId: occurrenceId, kind: "workflow_decision", async: true, title: "Owner Decision Required",
      options: [{ optionId: "confirm", name: snapshot.options[0]!.label, kind: "allow_once" },
        { optionId: "__workflow_deny__", name: "Do Not Proceed", kind: "reject_once" }],
      context: { toolName: "Typed Workflow Decision", input: JSON.stringify(snapshot, null, 2) },
      workflowDecision: { occurrenceId, requestId: occurrenceId, sessionId: "evidence-session", controllingSessionId: "evidence-session",
        category: "owner_decision", resourceKey: host, resourceDigest: "a".repeat(64), authority: "human", status: "pending",
        createdAt: Date.now(), policyRevision: 1, resourceSnapshot: snapshot } };
  });
  return { pending, messages };
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 360, height: 800 }]) {
  for (const theme of ["dark", "light"]) {
    test(`owner operation approvals at ${viewport.width}px in ${theme}`, async ({ page }) => {
      const dir = process.env.OWNER_OPERATION_EVIDENCE;
      if (dir) test.setTimeout(120_000);
      await page.setViewportSize(viewport);
      for (const state of states) {
        if (state !== "script" && (process.env.SSH_EVIDENCE || (!dir && state !== "policy"))) continue;
        for (const stress of [false, true]) {
          const data = fixture(state, stress);
          if (!data.pending.length && stress) continue;
          const key = state + String(stress);
          await page.addInitScript(({ key, data }) => {
            if (new URLSearchParams(location.search).get("key") === key) Object.assign(window, { __OWNER_OPERATION_FIXTURE__: data });
          }, { key, data });
          await page.goto(`/request-surfaces-e2e.html?scenario=owner-operation&theme=${theme}&key=${key}`);
          await expect(page.getByText(data.messages[0]!, { exact: true })).toBeVisible();
          const activity = page.getByRole("region", { name: "Session Activity" });
          await expectFullyInViewport(activity);
          await expectNoHorizontalOverflow(page.getByRole("main"));
          await expectTextContrast(activity);
          if (data.pending.length) {
            const card = page.getByRole("region", { name: "Owner Decision Required" });
            await expectFullyInViewport(page.getByRole("button", { name: "Do Not Proceed" }));
            await expectFullyInViewport(page.getByRole("button", { name: data.pending[0]!.options[0]!.name }));
            await expectWithinWidth(card, page.getByRole("region", { name: "Pending Requests" }));
            await expectTextContrast(card);
            await expectAssistantControlLayout(card, viewport.width, "button:enabled, summary");
            const metrics = await card.evaluate(root => {
              const controls = Array.from(root.querySelectorAll("button:enabled, summary"))
                .filter(e => e.getClientRects().length).map(e => e.getBoundingClientRect());
              const gaps = controls.flatMap((a, i) => controls.slice(i + 1).map(b =>
                Math.max(a.left - b.right, b.left - a.right, a.top - b.bottom, b.top - a.bottom)));
              const numbers = Array.from(root.querySelectorAll("*")).filter(e => e.getClientRects().length &&
                Array.from(e.childNodes).some(n => n.nodeType === Node.TEXT_NODE && /\d/.test(n.textContent ?? "")));
              return { minTargetPx: Math.min(...controls.flatMap(r => [r.width, r.height])),
                gapPx: Math.min(...gaps), numeralPx: Math.min(...numbers.map(e => parseFloat(getComputedStyle(e).fontSize))) };
            });
            if (dir) console.log(viewport.width, theme, state, stress, metrics);
            expect(metrics.minTargetPx).toBeGreaterThanOrEqual(24);
            expect(metrics.gapPx).toBeGreaterThanOrEqual(4);
            expect(metrics.numeralPx).toBeGreaterThanOrEqual(12);
          }
          const path = `${dir}/approval-${viewport.width}x${viewport.height}-${theme}-${state}-${stress ? "long" : "normal"}`;
          if (dir) await page.screenshot({ path: path + ".png" });
          if (data.pending.length) {
            await page.getByRole("button", { name: "Expand Decision" }).click();
            await expectFullyInViewport(page.getByRole("button", { name: "Do Not Proceed" }));
            await expectFullyInViewport(page.getByRole("button", { name: data.pending[0]!.options[0]!.name }));
            await expectNoHorizontalOverflow(page.getByRole("main"));
            if (dir) await page.screenshot({ path: path + "-expanded.png" });
            if (state === "script") {
              const script = page.getByText(/cat monitor[.]conf/).first();
              await script.scrollIntoViewIfNeeded();
              await expect(script).toBeVisible();
              if (process.env.SSH_EVIDENCE) await page.screenshot({ path: `${process.env.SSH_EVIDENCE}/script-${viewport.width}-${theme}-${stress}.png` });
            }
            const expiry = page.getByText(/^Expires /);
            await expiry.scrollIntoViewIfNeeded();
            await expectFullyInViewport(expiry);
            if (dir && viewport.width === 360) await page.screenshot({ path: path + "-details.png" });
          }
        }
      }
    });
  }
}
