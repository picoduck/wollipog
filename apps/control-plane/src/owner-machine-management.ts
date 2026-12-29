import { hasHarnessWork } from "./box-lifecycle.js";
import { randomUUID } from "node:crypto";
import { automaticAccountSwitchForRunner } from "./automatic-account-switch-compatibility.js";
import { readProviderAccountSelection } from "./owner-provider-selection.js";
import { renameAssistantInstallation } from "./owner-installation-management.js";
import { runnerCapabilityRequirementError, runnerSupportsProtocol, workspaceRemovalBlockedMessage, type ResourceScope } from "@wollipog/protocol";
import type { ControlPlaneDb } from "./db.js";
import { isRunnerRequestNotSentError, type Hub } from "./hub.js";
import type { SessionsService } from "./sessions.js";
import { OwnerManagement, type OwnerManagementHandler } from "./owner-management.js";
import { humanGlobalResourceAuthorizationError } from "./identity.js";
import { failureBody } from "./capability-refusal.js";
import { projectName, requestedAccessScope, accessScopeOwnerFromQuery, accessScopeTransitionError, accessScopePreviewForPrincipal } from "./project-management-validation.js";

/** Machine/Workspace application services shared by owner HTTP and Assistant transports. */
export function createOwnerMachineManagement(db: ControlPlaneDb, hub: Hub, svc: SessionsService, updating = new Set<string>()) {
  const management = new OwnerManagement();
  const define = (method: string, path: string, handler: OwnerManagementHandler) => {
    management.define(method, path, (req, reply) => {
      const error = humanGlobalResourceAuthorizationError(method, path, req.principal);
      return error ? reply.code(403).send({error}) : handler(req, reply);
    });
  };
  define("PUT", "/api/runners/:id/harness-installation", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const principal = req.principal;
    if (!principal || !db.canManageRunner(principal, id)) {
      return reply.code(403).send({ error: "Machine owner or organization admin permission is required" });
    }
    const body = req.body as { agentId?: unknown; installationId?: unknown } | undefined;
    const agentId = body?.agentId;
    const installationId = body?.installationId;
    if (typeof agentId !== "string" || !agentId || agentId.length > 256) {
      return reply.code(400).send({ error: "agentId must identify a discovered installation" });
    }
    if (typeof installationId !== "string" || !installationId || installationId.length > 256) {
      return reply.code(400).send({ error: "installationId must match the installation shown" });
    }
    const runner = db.getRunner(id);
    if (!runner) return reply.code(404).send({ error: "runner not found" });
    if (!runnerSupportsProtocol(runner.protocolVersion, "harnessInstallations")) {
      return reply.code(409).send(runnerCapabilityRequirementError(runner.protocolVersion, "harnessInstallations", "harness installation selection"));
    }
    const selection = db.selectHarnessInstallation(id, agentId, installationId);
    if (!selection) return reply.code(409).send({ error: "This installation is no longer available for selection" });
    db.replaceSubscriptionUsageSnapshots(id, []);
    const effectiveSwitching = automaticAccountSwitchForRunner(
      db.machineAutomaticAccountSwitchConfiguration(id),
      runner.protocolVersion,
      db.getRunner(id)?.harnessSelections,
    );
    if (runner.status === "online" && effectiveSwitching && !effectiveSwitching.enabled) {
      hub.sendToRunner(id, { type: "configure_automatic_account_switch", ...effectiveSwitching });
    }
    if (runnerSupportsProtocol(runner.protocolVersion, "harnessSelectionBackgroundConsumers")) {
      hub.sendToRunner(id, {
        type: "configure_harness_installation_choices",
        choices: db.getRunner(id)?.harnessSelections?.map((item) => ({
          family: item.family, context: item.context, installationId: item.installationId,
        })) ?? [],
      });
    }
    hub.runnerChanged(id);
    return { selection };
  });

  define("PUT", "/api/runners/:id/target-harness-installation", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const principal = req.principal;
    if (!principal || !db.canManageRunner(principal, id)) {
      return reply.code(403).send({ error: "Machine owner or organization admin permission is required" });
    }
    const body = (req.body ?? {}) as { targetId?: unknown; agentId?: unknown; installationId?: unknown };
    if (typeof body.targetId !== "string" || !body.targetId || body.targetId.length > 512 ||
        typeof body.agentId !== "string" || !body.agentId || body.agentId.length > 128 ||
        typeof body.installationId !== "string" || !/^[a-f0-9]{24}$/.test(body.installationId)) {
      return reply.code(400).send({ error: "Target, agent, and installation must match a discovered candidate" });
    }
    const runner = db.getRunner(id);
    if (!runner) return reply.code(404).send({ error: "runner not found" });
    if (!runnerSupportsProtocol(runner.protocolVersion, "targetHarnessInstallations")) {
      return reply.code(409).send(runnerCapabilityRequirementError(runner.protocolVersion, "targetHarnessInstallations", "target harness installation selection"));
    }
    const selection = db.selectTargetHarnessInstallation(id, body.targetId, body.agentId, body.installationId);
    if (!selection) return reply.code(409).send({ error: "This target installation is no longer available for selection" });
    hub.runnerChanged(id);
    return { selection };
  });
  define("GET", "/api/runners/:id/provider-account-selection", (req, reply) => {
    const result = readProviderAccountSelection(db, svc, req.principal, (req.params as {id: string}).id, req.query as Parameters<typeof readProviderAccountSelection>[4]);
    return reply.code(result.status).send(result.body);
  });
  define("POST", "/api/assistant-connections/installation", (req, reply) => {
    const result = renameAssistantInstallation(db, req.principal, (req.body as {name?: unknown} | null)?.name);
    return reply.code(result.status).send(result.body);
  });
  define("PATCH", "/api/runners/:id", (req, reply) => {
    const {id} = req.params as {id: string};
    if (!db.canManageRunner(req.principal, id)) return reply.code(403).send({error: "Machine owner or organization admin permission is required"});
    const body = (req.body ?? {}) as {displayName?: unknown};
    if (typeof body.displayName !== "string") return reply.code(400).send({error: "displayName must be a string"});
    const displayName = body.displayName.trim();
    if (displayName && !projectName(displayName)) return reply.code(400).send({error: "displayName must be 120 characters or fewer and contain no control characters"});
    const boxId = db.boxIdForRunner(id);
    if (!db.getRunner(id) && !boxId) return reply.code(404).send({error: "runner not found"});
    db.setMachineDisplayName(id, displayName);
    hub.runnerChanged(id);
    if (boxId) hub.boxChanged(boxId);
    return {ok: true};
  });
  define("POST", "/api/runners/:id/harness-update", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (req.entryPoint !== "dashboard" || !db.canManageRunner(req.principal, id)) {
      return reply.code(403).send({ error: "A Machine operator must start the update in Connections." });
    }
    const { agentId, installationId, offerId } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof agentId !== "string" || typeof installationId !== "string" ||
        typeof offerId !== "string" || !/^[a-f0-9]{64}$/.test(offerId)) {
      return reply.code(400).send({ error: "Select an exact harness release." });
    }
    const runner = db.getRunner(id);
    const agent = runner?.agents.find(a => a.id === agentId && a.installation?.id === installationId);
    const boxId = db.boxIdForRunner(id);
    if (!runner || !hub.isRunnerOnline(id) || (boxId && db.getBox(boxId)?.status !== "online") ||
        !runnerSupportsProtocol(runner.protocolVersion, agent?.update?.releaseManager ? "verifiedHarnessReleases" : "harnessUpdates") ||
        agent?.update?.offerId !== offerId || agent.update.managedExternally || agent.update.status !== "update_available") {
      return reply.code(409).send({ error: "This offer is unavailable. Reconnect and check again." });
    }
    if (hasHarnessWork(db.listSessions({ includeArchived: true }), id)) {
      return reply.code(409).send({ error: "Wait for active work to finish, then retry." });
    }
    if (updating.has(id) || runner.antigravitySetup?.managedInstall?.operation?.status === "running") {
      return reply.code(409).send({ error: "A Machine update is in progress." });
    }
    updating.add(id);
    const requestId = randomUUID();
    try {
      const result = await hub.requestFromRunner(id, requestId, {
        type: "update_harness", runnerId: id, requestId, agentId, installationId, offerId,
      }, agent.update.releaseManager ? 360_000 : 120_000);
      if (result.type === "harness_update_result") {
        if (result.outcome === "verified") return { version: agent.update.releaseManager
          ? agent.update.latestPublishedVersion : agent.update.latestKnownCompatibleVersion };
        if (result.outcome === "busy") return reply.code(409).send({ error: "Wait for live sessions and other updates to finish, then retry." });
        if (result.outcome === "stale") return reply.code(409).send({ error: "The installation or release changed. Check again before updating." });
        if (result.outcome === "failed") return reply.code(409).send({ error: agent.update.releaseManager
          ? "Update failed. Check access to the installation and release source, then choose Check Again."
          : "Activation failed. Check the managed directory and release, then retry." });
      }
    } catch {
      // A lost acknowledgement cannot establish whether activation happened.
    } finally {
      updating.delete(id);
    }
    return reply.code(504).send({ error: "The update may have applied. Check again and verify the installed version before retrying." });
  });
  define("POST", "/api/runners/:id/rediscover", (req, reply) => {
    const {id} = req.params as {id: string};
    if (!db.canManageRunner(req.principal, id)) return reply.code(403).send({error: "Machine owner or organization admin permission is required"});
    if (!hub.isRunnerOnline(id)) return reply.code(409).send({error: "runner is offline"});
    if (!hub.sendToRunner(id, {type: "rediscover", runnerId: id})) return reply.code(503).send({error: "runner not reachable"});
    return {ok: true};
  });
  define("DELETE", "/api/runners/:id", (req, reply) => {
    const {id} = req.params as {id: string};
    if (!db.canManageRunner(req.principal, id)) return reply.code(403).send({error: "Machine owner or organization admin permission is required"});
    if (hub.isRunnerOnline(id)) return reply.code(409).send({error: "runner is online — stop it before removing"});
    if (db.boxIdForRunner(id)) return reply.code(409).send({error: "this runner belongs to a box — remove the box instead (DELETE /api/boxes/:id)"});
    const removalAudiences = hub.captureRunnerSessionRemovalAudiences?.(id);
    const projectIds = db.projectIdsForRunner(id), removed = db.deleteRunner(id);
    if (!removed) return reply.code(404).send({error: "runner not found"});
    for (const sessionId of removed.sessionIds) {
      hub.sessionRemoved(sessionId, false, undefined, removalAudiences?.get(sessionId));
    }
    hub.runnerRemoved(id);
    for (const projectId of projectIds) hub.projectChangedById(projectId);
    return reply.code(204).send(undefined);
  });
  define("GET", "/api/runners/:id/external-sessions", async (req, reply) => {
    const {id} = req.params as {id: string}, query = (req.query ?? {}) as {agentId?: unknown};
    if (!db.canAccessRunner(req.principal, id)) return reply.code(404).send({error: "runner not found"});
    if (query.agentId !== undefined && typeof query.agentId !== "string") return reply.code(400).send({error: "agentId must be a string"});
    const result = await svc.listExternalSessions(id, query.agentId || undefined);
    return result.ok ? {sessions: result.data} : reply.code(result.status).send(failureBody(result));
  });
  define("GET", "/api/runners/:id/list-directory", async (req, reply) => {
    const {id} = req.params as {id: string}, query = (req.query ?? {}) as {path?: unknown; distro?: unknown};
    if (!db.canAccessRunner(req.principal, id)) return reply.code(404).send({error: "runner not found"});
    if ((query.path !== undefined && typeof query.path !== "string") || (query.distro !== undefined && typeof query.distro !== "string")) return reply.code(400).send({error: "path and distro must be strings"});
    const result = await svc.listDirectory(id, query.path ?? "", query.distro || undefined);
    return result.ok ? result.data : reply.code(result.status).send(failureBody(result));
  });
  for (const register of [false, true]) define("POST", `/api/runners/:runnerId/workspaces${register ? "/register" : ""}`, (req, reply) => {
    const {runnerId} = req.params as {runnerId: string};
    if (!db.canManageRunner(req.principal, runnerId)) return reply.code(403).send({error: "Machine owner or organization admin permission is required"});
    const body = (req.body ?? {}) as {name?: unknown; path?: unknown; owner?: unknown};
    const name = typeof body.name === "string" ? body.name.trim() : "", path = typeof body.path === "string" ? body.path.trim() : "";
    if (!name || !path) return reply.code(400).send({error: "name and path are required"});
    if (!db.getRunner(runnerId)) return reply.code(404).send({error: "runner not found"});
    // Without an owner the new Workspace is private to the person adding it, as before #4683. A
    // chosen owner passes the access-scope endpoints' own rules, as a change away from that private
    // default, and a shared one may not reach further than the Machine does. Naming yourself is the
    // default itself, so it registers exactly as leaving the owner out does.
    const privateScope: ResourceScope = {organizationId: req.principal.organizationId, owner: {kind: "user", userId: req.principal.userId}};
    let scope = privateScope;
    if (body.owner !== undefined) {
      const requested = requestedAccessScope(db, req.principal, body.owner);
      if (!requested.ok) return reply.code(requested.status).send({error: requested.error});
      const transitionError = accessScopeTransitionError(db, req.principal, privateScope, requested.scope);
      if (transitionError) return reply.code(403).send({error: transitionError});
      if (requested.scope.owner.kind !== "user") {
        const runnerScope = db.runnerScope(runnerId);
        if (!runnerScope || !db.scopeAudienceContainedWithMembership(requested.scope, runnerScope)) {
          return reply.code(403).send({error: "workspace access must not be broader than its Machine's access"});
        }
      }
      scope = requested.scope;
    }
    if (!hub.isRunnerOnline(runnerId)) return reply.code(409).send({error: "runner is offline"});
    try {
      const workspace = register ? db.registerMachineWorkspace(runnerId, {name, path}, scope) : db.createWorkspace(runnerId, {name, path}, scope);
      hub.runnerChanged(runnerId);
      if (!register) for (const projectId of db.projectIdsForWorkspace(runnerId, workspace.id)) hub.projectChangedById(projectId);
      return {workspace};
    } catch (error) {
      if (!register) throw error;
      const message = (error as Error).message;
      return reply.code(message.includes("already registered") ? 409 : 400).send({error: message});
    }
  });
  define("POST", "/api/runners/:runnerId/workspaces/:workspaceId/rename", (req, reply) => {
    const {runnerId, workspaceId} = req.params as {runnerId: string; workspaceId: string};
    const body = (req.body ?? {}) as {name?: unknown};
    if (typeof body.name !== "string") return reply.code(400).send({error: "name must be a string"});
    if (!db.getRunner(runnerId)) return reply.code(404).send({error: "runner not found"});
    if (!db.canManageWorkspace(req.principal, runnerId, workspaceId)) return reply.code(404).send({error: "workspace not found"});
    const projects = db.projectIdsForWorkspace(runnerId, workspaceId);
    db.renameWorkspace(runnerId, workspaceId, body.name);
    hub.runnerChanged(runnerId);
    for (const id of projects) hub.projectChangedById(id);
    for (const id of db.sessionIdsForWorkspace(runnerId, workspaceId)) hub.sessionChangedById(id);
    return {ok: true};
  });
  define("DELETE", "/api/runners/:runnerId/workspaces/:workspaceId", async (req, reply) => {
    const {runnerId, workspaceId} = req.params as {runnerId: string; workspaceId: string};
    const runner = db.getRunner(runnerId);
    if (!runner) return reply.code(404).send({error: "runner not found"});
    if (!db.canManageWorkspace(req.principal, runnerId, workspaceId)) return reply.code(404).send({error: "workspace not found"});
    const source = db.workspaceSource(runnerId, workspaceId);
    if (!source) return reply.code(404).send({error: "workspace not found"});
    if (!hub.isRunnerOnline(runnerId)) return reply.code(409).send({error: "runner is offline"});
    if (source === "configured" && !runnerSupportsProtocol(runner.protocolVersion, "workspaceRemoval")) return reply.code(409).send(runnerCapabilityRequirementError(runner.protocolVersion, "workspaceRemoval", "removing configured workspaces"));
    const started = db.beginWorkspaceRemoval(runnerId, workspaceId);
    if (!started) return reply.code(404).send({error: "workspace not found"});
    if (!started.ok) return reply.code(409).send({error: workspaceRemovalBlockedMessage(started.blockers), blockers: started.blockers});
    hub.runnerChanged(runnerId);
    if (started.source === "managed") return {removed: true};
    const requestId = `workspace_remove_${randomUUID()}`;
    try {
      const result = await hub.requestFromRunner(runnerId, requestId, {type: "remove_workspace", requestId, runnerId, workspaceId, path: started.path});
      if (result.type !== "remove_workspace_result" || !result.ok) {
        db.cancelWorkspaceRemoval(runnerId, workspaceId);
        hub.runnerChanged(runnerId);
        return result.type === "remove_workspace_result" ? reply.code(409).send({error: result.error ?? "The machine could not remove the workspace."}) : reply.code(502).send({error: "unexpected runner reply"});
      }
    } catch (error) {
      if (isRunnerRequestNotSentError(error)) {
        db.cancelWorkspaceRemoval(runnerId, workspaceId);
        hub.runnerChanged(runnerId);
        return reply.code(409).send({error: "runner is offline"});
      }
      return reply.code(504).send({error: "The machine didn't confirm the removal. The workspace stays hidden, and comes back when the machine reconnects if it wasn't removed."});
    }
    db.finishWorkspaceRemoval(runnerId, workspaceId);
    return {removed: true};
  });
  define("GET", "/api/runners/:runnerId/workspaces/:workspaceId/access-scope", (req, reply) => {
    const {runnerId, workspaceId} = req.params as {runnerId: string; workspaceId: string}, principal = req.principal;
    if (!db.canManageWorkspace(principal, runnerId, workspaceId)) return reply.code(404).send({error: "workspace not found"});
    const requested = requestedAccessScope(db, principal, accessScopeOwnerFromQuery(req.query));
    if (!requested.ok) return reply.code(requested.status).send({error: requested.error});
    const current = db.workspaceScope(runnerId, workspaceId);
    if (!current) return reply.code(404).send({error: "workspace not found"});
    const error = accessScopeTransitionError(db, principal, current, requested.scope);
    if (error) return reply.code(403).send({error});
    const preview = db.previewWorkspaceAccessScope(runnerId, workspaceId, requested.scope);
    return preview ? {preview: accessScopePreviewForPrincipal(db, principal, preview)} : reply.code(404).send({error: "workspace not found"});
  });
  define("GET", "/api/projects/:id/access-scope", (req, reply) => {
    const {id} = req.params as {id: string}, principal = req.principal;
    if (!db.canManageProject(principal, id) || !db.getProjectForPrincipal(principal, id)) return reply.code(404).send({error: "project not found"});
    const requested = requestedAccessScope(db, principal, accessScopeOwnerFromQuery(req.query));
    if (!requested.ok) return reply.code(requested.status).send({error: requested.error});
    const current = db.projectScope(id);
    if (!current) return reply.code(404).send({error: "project not found"});
    const error = accessScopeTransitionError(db, principal, current, requested.scope);
    if (error) return reply.code(403).send({error});
    const preview = db.previewProjectAccessScope(id, requested.scope);
    return preview ? {preview} : reply.code(404).send({error: "project not found"});
  });
  return management;
}
