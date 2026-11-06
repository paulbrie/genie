"use client";

import { useEffect } from "react";
import { useDeepSubject, useSubject } from "subjecto/react";
import { LayoutGrid, FolderKanban, Activity, Container, FileText, ScrollText, MessageCircle, SquareKanban, Settings, Database, Network, Users, Shield, ChefHat, HelpCircle, Boxes, Clock, Cloud, Bot, BookOpen, Mail } from "lucide-react";
import type { DockerInfo, NavKey } from "@/store/types";
import { $activeNav, $auth, $docker, $mail, $presenceSessions } from "@/store/subjects";
import { loadMailboxes } from "@/store/actions";
import { cn } from "@/lib/utils";
import { useNavigate } from "@/lib/navigation";
import { adminBarNavKeysForRole } from "@/components/ui/superadmin-top-bar";

const baseNavItems: { key: NavKey; label: string; icon: typeof LayoutGrid }[] = [
  { key: "projects", label: "Projects", icon: FolderKanban },
  { key: "agents", label: "Agents", icon: Bot },
  { key: "clouds", label: "Clouds", icon: Cloud },
  { key: "processes", label: "Processes", icon: Activity },

  { key: "docker", label: "Docker", icon: Container },
  { key: "docs", label: "Docs", icon: FileText },
  { key: "knowledge", label: "Concepts", icon: BookOpen },
  { key: "logs", label: "Logs", icon: ScrollText },
  { key: "mail", label: "Mail", icon: Mail },
  { key: "chat", label: "Team chat", icon: MessageCircle },
  { key: "history", label: "History", icon: Clock },
  { key: "tracker", label: "Tracker", icon: SquareKanban },
  { key: "settings", label: "Settings", icon: Settings },
  { key: "admin", label: "Admin", icon: Database },
  { key: "architecture", label: "Architecture", icon: Network },
  { key: "topology", label: "Topology", icon: Boxes },
  { key: "users", label: "Connected Users", icon: Users },
  { key: "security", label: "Security", icon: Shield },
  { key: "help", label: "Help", icon: HelpCircle },
];

export function SidebarNav() {
  const [activeNav] = useSubject($activeNav);
  const [auth] = useSubject($auth);
  const [docker] = useSubject($docker);
  const [sessions] = useSubject($presenceSessions);
  const { navigateToNav } = useNavigate();
  const uniqueUserCount = new Set(sessions.map(s => s.id)).size;
  const [mailboxes] = useDeepSubject($mail, "mailboxes");
  const userId = auth.user?.id;
  // Mailboxes decide whether Mail shows at all, so fetch them once signed in.
  useEffect(() => {
    if (userId) loadMailboxes();
  }, [userId]);
  const mailUnread = (mailboxes ?? []).reduce((n, b) => n + b.unread, 0);
  const role = auth.user?.role;
  const isAdmin = role === "admin" || role === "superadmin";
  const isTazcloud = role === "tazcloud";
  const adminBarKeys = adminBarNavKeysForRole(role);

  // Plain users can't provision/manage VMs, so Clouds is hidden from them
  // entirely (nav + /clouds route — see navAllowedForRole). It stays for the
  // cloud-focused tazcloud role and for admins. Mirror this in routes.ts.
  const standardUserKeys = new Set<NavKey>(["projects", "agents", "mail", "tracker", "chat", "history", "settings"]);
  const tazcloudKeys = new Set<NavKey>([...standardUserKeys, "clouds"]);
  const isSuperadmin = role === "superadmin";
  // Mail only for users with a mailbox; superadmins always (setup + catch-all).
  const hasMail = isSuperadmin || (mailboxes ?? []).length > 0;
  const items = (isAdmin
    ? baseNavItems.filter(
        (item) =>
          !adminBarKeys.has(item.key) &&
          // "Concepts" (the Genie-internals knowledge bundle) is superadmin-only.
          (item.key !== "knowledge" || isSuperadmin),
      )
    : isTazcloud
      ? [
          ...baseNavItems.filter((item) => tazcloudKeys.has(item.key)),
          { key: "recipes" as NavKey, label: "Recipes", icon: ChefHat },
        ]
      : baseNavItems.filter((item) => standardUserKeys.has(item.key))
  ).filter((item) => item.key !== "mail" || hasMail);

  return (
    <nav className="flex flex-col gap-0.5">
      {items.map(({ key, label, icon: Icon }) => (
        <button
          key={key}
          onClick={() => navigateToNav(key)}
          className={cn(
            "flex items-center gap-2 px-2.5 py-1.5 rounded-md border-none",
            "text-lg font-medium cursor-pointer transition-colors duration-150",
            key === activeNav
              ? "bg-background text-text"
              : "bg-transparent text-overlay0 hover:bg-background hover:text-subtext0"
          )}
        >
          <Icon
            size={16}
            className={cn(
              "shrink-0",
              key === activeNav ? "text-text" : "text-overlay0"
            )}
          />
          {label}
          {key === "docker" && docker.daemonRunning && (
            <span className="w-2 h-2 rounded-full bg-green shrink-0" />
          )}
          {key === "mail" && mailUnread > 0 && (
            <span className="ml-auto text-[11px] text-background bg-mauve px-1.5 py-0.5 rounded-full tabular-nums">{mailUnread}</span>
          )}
          {key === "users" && uniqueUserCount > 0 && (
            <span className="ml-auto text-[11px] text-overlay0 bg-surface0 px-1.5 py-0.5 rounded-full tabular-nums">{uniqueUserCount}</span>
          )}
        </button>
      ))}
    </nav>
  );
}
