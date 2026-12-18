// Manager-side REST endpoint for the genie-* MCP services.
//
// The VM's Claude reaches these over HTTPS (POST /api/vps/mcp/:service) using
// its per-instance bearer token — the same token the stats daemon posts with.
// No reverse SSH tunnels: the config is static and survives manager restarts.
//
// Auth resolves the token to its (projectId, instanceId) owner, then each
// service's pure `handle*` is invoked with the context it needs, built here.
// genie-browser is intentionally absent — it needs the user's local Chrome
// extension and has no server-reachable transport.

import http from "node:http";
import { type JsonRpcRequest, jsonRpcError, respondMcp } from "./mcp-jsonrpc.js";
import { resolveStatsToken } from "./stats-token-service.js";
import { getCachedSession } from "./ssh-session-cache.js";
import * as projectService from "../projects/project-service.js";
import { handleTrackerRequest } from "./mcp-tracker-server.js";
import { handleSecurityMcpRequest } from "./mcp-security-server.js";
import { handleNotifyMcpRequest } from "./mcp-notify-server.js";
import { handleStorageMcpRequest } from "./mcp-storage-server.js";
import { handleMailMcpRequest } from "./mcp-mail-server.js";
import { instancePublicOrigin } from "./vps-sso-origin.js";

/** The genie-* services served over REST. Mirrors MCP_REST_SERVICES in
 *  mcp-config-merge.ts (the set written into the VM's .mcp.json). */
export type McpRestService = "tracker" | "security" | "notify" | "storage" | "mail";

/** Manager-side side effects the handlers need, injected to avoid importing
 *  ws-server here (which would form an import cycle). */
export interface McpRestDeps {
  /** Broadcast a saved chat message to the connected WS clients of these users. */
  broadcastChatMessage: (memberIds: string[], conversationId: string, message: unknown) => void;
  /** Nudge connected clients to refresh the tracker list after an issue change. */
  onIssueUpdated: () => void;
  /** A mailbox changed (genie-mail): refresh the Mail panels that show it. */
  onMailChanged: (mailboxId: string) => void;
}

/**
 * Handle one `/api/vps/mcp/:service` request: authenticate the bearer token,
 * build the service context from its owner, and frame the JSON-RPC reply. The
 * caller has already matched `service` from the URL.
 */
export async function handleMcpRestRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  service: McpRestService,
  deps: McpRestDeps,
): Promise<void> {
  const authHeader = req.headers.authorization ?? "";
  if (!authHeader.startsWith("Bearer ")) {
    res.writeHead(401, { "Content-Type": "application/json" })
      .end(JSON.stringify({ error: "Missing bearer token" }));
    return;
  }
  const owner = await resolveStatsToken(authHeader.slice(7).trim());
  if (!owner) {
    res.writeHead(401, { "Content-Type": "application/json" })
      .end(JSON.stringify({ error: "Invalid token" }));
    return;
  }

  await respondMcp(req, res, (parsed) => dispatch(service, parsed, owner.projectId, owner.instanceId, deps));
}

function dispatch(
  service: McpRestService,
  parsed: JsonRpcRequest,
  projectId: string,
  instanceId: string,
  deps: McpRestDeps,
): Promise<object | null> {
  switch (service) {
    case "security":
      return handleSecurityMcpRequest(parsed, projectId);
    case "notify":
      return handleNotifyMcpRequest(parsed, { broadcastChatMessage: deps.broadcastChatMessage });
    case "tracker":
      return handleTrackerRequest(projectId, parsed, { onIssueUpdated: deps.onIssueUpdated });
    case "storage":
      return handleStorageMcpRequest2(parsed, projectId, instanceId);
    case "mail":
      return handleMailMcpRequest2(parsed, projectId, instanceId, deps);
  }
}

/** Mail needs the project's name and the instance's label, which name the
 *  server's mailbox when it's made, and the server's public host, which names
 *  it in signed mail: the token's own instance, never what the caller says. */
async function handleMailMcpRequest2(
  parsed: JsonRpcRequest,
  projectId: string,
  instanceId: string,
  deps: McpRestDeps,
): Promise<object | null> {
  const project = await projectService.getById(projectId);
  const instance = project?.vpsInstances.find((v) => v.id === instanceId);
  if (!project || !instance) {
    return jsonRpcError(parsed.id, -32000, "VPS instance not found for this token");
  }
  let publicHost: string | null = null;
  try {
    const origin = instancePublicOrigin(instance);
    publicHost = origin ? new URL(origin).hostname : null;
  } catch {
    // Not a URL: signed mail names the server by its mailbox instead.
  }
  return handleMailMcpRequest(parsed, {
    server: {
      projectId,
      instanceId,
      projectName: project.name,
      instanceLabel: instance.label ?? "",
      multiple: project.vpsInstances.length > 1,
      publicHost,
    },
    onMailChanged: deps.onMailChanged,
  });
}

/** Storage needs an SSH session back into the VM (for screenshots + reading
 *  files to upload) and the project name as the storage key prefix — both
 *  resolved from the token's owner. */
async function handleStorageMcpRequest2(
  parsed: JsonRpcRequest,
  projectId: string,
  instanceId: string,
): Promise<object | null> {
  const project = await projectService.getById(projectId);
  const instance = project?.vpsInstances.find((v) => v.id === instanceId);
  if (!project || !instance) {
    return jsonRpcError(parsed.id, -32000, "VPS instance not found for this token");
  }
  const sshSession = await getCachedSession(instance.connection);
  return handleStorageMcpRequest(parsed, { sshSession, projectName: project.name });
}
