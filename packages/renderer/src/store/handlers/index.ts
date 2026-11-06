import { handlers as authHandlers } from "./auth";
import { handlers as systemHandlers } from "./system";
import { handlers as appsHandlers } from "./apps";
import { handlers as chatHandlers } from "./chat";
import { handlers as conversationHandlers } from "./conversation";
import { handlers as terminalHandlers } from "./terminal";
import { handlers as managerPtyHandlers } from "./manager-pty";
import { handlers as claudeStreamHandlers } from "./claude-stream";
import { handlers as projectsHandlers } from "./projects";
import { handlers as docsHandlers } from "./docs";
import { handlers as projectFilesHandlers } from "./project-files";
import { handlers as vpsHandlers } from "./vps";
import { handlers as trackerHandlers } from "./tracker";
import { handlers as adminHandlers } from "./admin";
import { handlers as securityHandlers } from "./security";
import { handlers as presenceHandlers } from "./presence";
import { handlers as recipesHandlers } from "./recipes";
import { handlers as claudePluginsHandlers } from "./claude-plugins";
import { handlers as orgSettingsHandlers } from "./org-settings";
import { handlers as sshHandlers } from "./ssh";
import { handlers as agentsHandlers } from "./agents";
import { handlers as serverMetricsHandlers } from "./server-metrics";
import { handlers as knowledgeHandlers } from "./knowledge";
import { handlers as mailHandlers } from "./mail";
import type { HandlerMap } from "./types";

const handlers: HandlerMap = Object.assign(
  {},
  authHandlers,
  systemHandlers,
  appsHandlers,
  chatHandlers,
  conversationHandlers,
  terminalHandlers,
  managerPtyHandlers,
  claudeStreamHandlers,
  projectsHandlers,
  docsHandlers,
  projectFilesHandlers,
  vpsHandlers,
  trackerHandlers,
  adminHandlers,
  securityHandlers,
  presenceHandlers,
  recipesHandlers,
  claudePluginsHandlers,
  orgSettingsHandlers,
  sshHandlers,
  agentsHandlers,
  serverMetricsHandlers,
  knowledgeHandlers,
  mailHandlers,
);

export function handleWsMessage(msg: { type: string; payload: any }): void {
  handlers[msg.type]?.(msg.payload);
}
