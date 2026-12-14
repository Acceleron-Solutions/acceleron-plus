"use client";

import React, {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import Link from "next/link";
import { createPortal } from "react-dom";
import { useRouter, useSearchParams } from "next/navigation";
import type { AppRole, Project, ProjectManagerRef } from "@/lib/types";
import { computeProjectHealth, HEALTH_META, type ProjectHealth } from "@/lib/project-health";
import { Button } from "@/components/ui/Button";
import { CodeChip, ColorBadge } from "@/components/ui/Badge";
import { Avatar, AvatarStack } from "@/components/ui/Avatar";
import { EmptyState } from "@/components/ui/Card";
import { Combobox } from "@/components/ui/Combobox";
import { SegmentedControl } from "@/components/ui/Tabs";
import { DropdownPanel } from "@/components/ui/DropdownPanel";
import { Toaster, toast } from "@/components/ui/Toast";
import { withBase } from "@/lib/base-path";
import { PmtHeaderTabs } from "@/components/layout/PmtHeaderTabs";
import {
  ManagerPickerPanel,
  prefetchPeople,
  type PickedManager,
} from "@/components/project/ManagerPicker";
import { cn, formatCurrency, formatStatus, projectStatusColor, compactCurrency, cleanProjectName, cleanProjectDesc } from "@/lib/utils";
import { formatISODate, parseISODate, todayISO } from "@/lib/dates";
import {
  PROJECT_TAXONOMY,
  ALL_CATEGORIES,
  ALL_PROJECT_TYPES,
  getTypesForCategory,
} from "@/lib/project-types";

export const PHASES = [
  "Discovery",
  "Design",
  "Build",
  "Execution",
  "Testing",
  "UAT",
  "Go-Live",
  "Hypercare",
  "Support",
  "Closure",
];

/** Kept for the service desk and project detail, which colour phases the same way. */
export function phaseColorClass(phase?: string) {
  switch (phase?.toLowerCase()) {
    case "discovery":
      return "bg-sky-50 text-sky-700 border-sky-200";
    case "design":
      return "bg-purple-50 text-purple-700 border-purple-200";
    case "build":
      return "bg-blue-50 text-blue-700 border-blue-200";
    case "execution":
      return "bg-emerald-50 text-emerald-700 border-emerald-200";
    case "testing":
      return "bg-amber-50 text-amber-700 border-amber-200";
    case "uat":
      return "bg-orange-50 text-orange-700 border-orange-200";
    case "go-live":
      return "bg-teal-50 text-teal-700 border-teal-200";
    case "hypercare":
      return "bg-rose-50 text-rose-700 border-rose-200";
    case "support":
      return "bg-indigo-50 text-indigo-700 border-indigo-200";
    case "closure":
      return "bg-neutral-100 text-neutral-700 border-neutral-200";
    default:
      return "bg-neutral-50 text-neutral-600 border-neutral-200";
  }
}

// ─── Filters ────────────────────────────────────────────────────

type StatusGroup = "all" | "active" | "pipeline" | "on_hold" | "closed";
type SortKey = "recent" | "name" | "end" | "budget" | "margin";

export function getMarginColorInfo(marginPercent: number | null | undefined): {
  tier: "green" | "yellow" | "orange" | "red" | "none";
  label: string;
  badgeClass: string;
  dotClass: string;
  textClass: string;
} {
  if (marginPercent === null || marginPercent === undefined || !Number.isFinite(Number(marginPercent))) {
    return {
      tier: "none",
      label: "Not set",
      badgeClass: "bg-navy-50 text-navy-500 border-navy-200",
      dotClass: "bg-navy-400",
      textClass: "text-navy-400",
    };
  }
  const m = Number(marginPercent);
  if (m >= 25) {
    return {
      tier: "green",
      label: "Healthy (≥25%)",
      badgeClass: "bg-green-50 text-green-800 border-green-200",
      dotClass: "bg-green-500",
      textClass: "text-green-700",
    };
  }
  if (m >= 15) {
    return {
      tier: "yellow",
      label: "Moderate (15–24%)",
      badgeClass: "bg-yellow-50 text-yellow-800 border-yellow-200",
      dotClass: "bg-yellow-500",
      textClass: "text-yellow-700",
    };
  }
  if (m >= 5) {
    return {
      tier: "orange",
      label: "Low (5–14%)",
      badgeClass: "bg-orange-50 text-orange-800 border-orange-200",
      dotClass: "bg-orange-500",
      textClass: "text-orange-700",
    };
  }
  return {
    tier: "red",
    label: "Critical (<5%)",
    badgeClass: "bg-red-50 text-red-800 border-red-200",
    dotClass: "bg-red-500",
    textClass: "text-red-700",
  };
}

const STATUS_GROUPS: Record<Exclude<StatusGroup, "all">, string[]> = {
  active: ["active"],
  pipeline: ["initiated", "planning"],
  on_hold: ["on_hold"],
  closed: ["closed", "cancelled"],
};

function groupOf(status: string): Exclude<StatusGroup, "all"> {
  if (status === "active") return "active";
  if (status === "on_hold") return "on_hold";
  if (status === "closed" || status === "cancelled") return "closed";
  return "pipeline";
}

interface Filters {
  q: string;
  status: StatusGroup;
  phase: string;
  category: string;
  projectType: string;
  classification: string;
  client: string;
  manager: string; // "all" | "none" | a manager key
  margin: string; // "all" | "green" | "yellow" | "orange" | "red"
  health: string;
  sort: SortKey;
}

const DEFAULT_FILTERS: Filters = { q: "", status: "all", phase: "all", category: "all", projectType: "all", classification: "all", client: "all", manager: "all", margin: "all", health: "all", sort: "recent" };
const FILTER_STORAGE_KEY = "pmt.projects.filters.v1";
const PAGE_SIZE_OPTIONS = [10, 25, 50, 100];
const DEFAULT_PAGE_SIZE = 25;

function getPageNumbers(current: number, total: number): (number | "...")[] {
  if (total <= 7) {
    return Array.from({ length: total }, (_, i) => i + 1);
  }
  if (current <= 4) {
    return [1, 2, 3, 4, 5, "...", total];
  }
  if (current >= total - 3) {
    return [1, "...", total - 4, total - 3, total - 2, total - 1, total];
  }
  return [1, "...", current - 1, current, current + 1, "...", total];
}

function readStoredFilters(): Filters {
  try {
    const raw = sessionStorage.getItem(FILTER_STORAGE_KEY);
    if (!raw) return DEFAULT_FILTERS;
    return { ...DEFAULT_FILTERS, ...JSON.parse(raw) };
  } catch {
    return DEFAULT_FILTERS;
  }
}

// ─── Small formatters ───────────────────────────────────────────

/** ₹50,00,000 → ₹50 L; the full figure stays in the tooltip. */
function compactINR(value: number | string | undefined | null): string {
  const n = typeof value === "string" ? parseFloat(value) : value;
  if (n === undefined || n === null || Number.isNaN(n)) return "—";
  if (Math.abs(n) >= 1e7) return `₹${trim(n / 1e7)} Cr`;
  if (Math.abs(n) >= 1e5) return `₹${trim(n / 1e5)} L`;
  if (Math.abs(n) >= 1e3) return `₹${trim(n / 1e3)} K`;
  return `₹${Math.round(n)}`;
}
const trim = (n: number) => (Math.round(n * 10) / 10).toString();

interface TimelineInfo {
  percent: number | null;
  label: string;
  tone: "muted" | "normal" | "soon" | "late" | "done";
}

function timelineFor(project: Project, today: Date): TimelineInfo {
  const start = parseISODate(project.startDate);
  const end = parseISODate(project.plannedEndDate);
  const st = String(project.status ?? "").trim().toLowerCase();
  const closed = st === "closed" || st === "cancelled";
  const day = 86_400_000;

  if (closed) return { percent: 100, label: formatStatus(project.status), tone: "done" };
  if (!start && !end) return { percent: null, label: "Dates not set", tone: "muted" };
  if (start && today < start) {
    const days = Math.ceil((start.getTime() - today.getTime()) / day);
    return { percent: 0, label: `Starts in ${days}d`, tone: "muted" };
  }
  if (!end) return { percent: null, label: "No end date", tone: "muted" };

  const left = Math.round((end.getTime() - today.getTime()) / day);
  const isClosure = String(project.currentPhase ?? "").toLowerCase() === "closure";
  if (left < 0) {
    return isClosure
      ? { percent: 100, label: "In Closure", tone: "done" }
      : { percent: 100, label: `${-left}d overdue`, tone: "late" };
  }

  const percent = start
    ? Math.min(100, Math.max(0, ((today.getTime() - start.getTime()) / Math.max(day, end.getTime() - start.getTime())) * 100))
    : null;
  if (left === 0) return { percent, label: "Due today", tone: "soon" };
  return { percent, label: `${left}d left`, tone: left <= 14 ? "soon" : "normal" };
}

function isTyping(target: EventTarget | null) {
  const el = target as HTMLElement | null;
  if (!el) return false;
  return el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName);
}

// ═══════════════════════════════════════════════════════════════

export function ProjectListClient({
  projects: initialProjects,
  userRole = "member",
  isMyProjects = false,
  title,
  subtitle,
}: {
  projects: Project[];
  userRole?: AppRole;
  isMyProjects?: boolean;
  title?: string;
  subtitle?: string;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const canManagePMs = userRole === "admin";

  type EnrichedProject = Project & {
    health?: ProjectHealth;
    incompleteReasons?: string[];
    ticketCount?: number;
    msrCount?: number;
  };

  const initialView = searchParams.get("view");
  const [section, setSection] = useState<"projects" | "ams" | "incomplete">(
    initialView === "ams" ? "ams" : initialView === "incomplete" ? "incomplete" : "projects"
  );
  useEffect(() => {
    const v = searchParams.get("view");
    setSection(v === "ams" ? "ams" : v === "incomplete" ? "incomplete" : "projects");
    const pmParam = searchParams.get("pm");
    const healthParam = searchParams.get("health");
    const clientParam = searchParams.get("client");
    const resetParam = searchParams.get("reset");
    if (pmParam || healthParam || clientParam || resetParam === "1") {
      setFilters({
        ...DEFAULT_FILTERS,
        ...(pmParam ? { manager: pmParam } : {}),
        ...(healthParam ? { health: healthParam } : {}),
        ...(clientParam ? { client: clientParam } : {}),
      });
    }
    setCurrentPage(1);
  }, [searchParams]);
  const [projects, setProjects] = useState<EnrichedProject[]>(initialProjects);
  const [showTransferAms, setShowTransferAms] = useState(false);
  const [transferSelected, setTransferSelected] = useState<Set<string>>(new Set());
  const [transferSearch, setTransferSearch] = useState("");
  const [transferTargetAms, setTransferTargetAms] = useState(true);
  const [transferError, setTransferError] = useState("");
  const [transferBusy, setTransferBusy] = useState(false);
  const [exportingIncomplete, setExportingIncomplete] = useState<"xlsx" | "csv" | null>(null);
  const [selectedIncomplete, setSelectedIncomplete] = useState<EnrichedProject | null>(null);
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);
  const [restored, setRestored] = useState(false);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);
  const [flashId, setFlashId] = useState<string | null>(null);
  const [today] = useState(() => parseISODate(todayISO())!);

  const searchRef = useRef<HTMLInputElement>(null);

  const deferredQuery = useDeferredValue(filters.q);

  // Filters survive opening a project and coming back, unless URL query params override them.
  useEffect(() => {
    const pmParam = searchParams.get("pm");
    const healthParam = searchParams.get("health");
    const clientParam = searchParams.get("client");
    const resetParam = searchParams.get("reset");
    if (pmParam || healthParam || clientParam || resetParam === "1") {
      setFilters({
        ...DEFAULT_FILTERS,
        ...(pmParam ? { manager: pmParam } : {}),
        ...(healthParam ? { health: healthParam } : {}),
        ...(clientParam ? { client: clientParam } : {}),
      });
    } else {
      setFilters(readStoredFilters());
    }
    setRestored(true);
    prefetchPeople();
    // Fetch enriched project metadata (health, incompleteReasons, AMS ticket/MSR counts)
    fetch("/api/pmt/projects")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.projects && Array.isArray(d.projects)) {
          setProjects(d.projects);
        }
      })
      .catch(() => {});
  }, []);
  useEffect(() => {
    if (!restored) return;
    try {
      sessionStorage.setItem(FILTER_STORAGE_KEY, JSON.stringify(filters));
    } catch {
      /* storage unavailable — filters just won't persist */
    }
  }, [filters, restored]);

  const update = useCallback(<K extends keyof Filters>(key: K, value: Filters[K]) => {
    setFilters((f) => ({ ...f, [key]: value }));
    setCurrentPage(1);
  }, []);

  const exportIncomplete = useCallback(
    async (format: "xlsx" | "csv") => {
      setExportingIncomplete(format);
      try {
        const params = new URLSearchParams({ format });
        if (filters.q.trim()) params.set("q", filters.q.trim());
        if (filters.status !== "all") params.set("status", filters.status);
        if (filters.phase !== "all") params.set("phase", filters.phase);
        if (filters.category !== "all") params.set("category", filters.category);
        if (filters.projectType !== "all") params.set("projectType", filters.projectType);
        if (filters.classification !== "all") params.set("classification", filters.classification);
        if (filters.client !== "all") params.set("client", filters.client);
        if (filters.manager !== "all") params.set("manager", filters.manager);
        if (filters.margin !== "all") params.set("margin", filters.margin);
        if (filters.health !== "all") params.set("health", filters.health);

        const res = await fetch(`/api/pmt/projects/incomplete/export?${params.toString()}`);
        if (!res.ok) {
          alert("Failed to export incomplete projects.");
          return;
        }
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `incomplete_projects_${new Date().toISOString().slice(0, 10)}.${format}`;
        a.click();
        URL.revokeObjectURL(url);
      } catch {
        alert("Failed to export incomplete projects.");
      } finally {
        setExportingIncomplete(null);
      }
    },
    [filters]
  );

  // "/" to search, "n" for a new project.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target)) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      if (e.key === "/") {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (e.key === "n" || e.key === "N") {
        e.preventDefault();
        router.push("/pmt/new");
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  // ── Counts, in one pass ───────────────────────────────────────
  const stats = useMemo(() => {
    const byGroup = { active: 0, pipeline: 0, on_hold: 0, closed: 0 };
    const byPhase = new Map<string, number>();
    const byCategory = new Map<string, number>();
    const byProjectType = new Map<string, number>();
    const byManager = new Map<string, { name: string; count: number }>();
    const clients = new Set<string>();
    let noManager = 0;
    let overdue = 0;

    for (const p of projects) {
      byGroup[groupOf(p.status)] += 1;
      const phase = p.currentPhase || "Discovery";
      byPhase.set(phase, (byPhase.get(phase) ?? 0) + 1);
      if (p.category) {
        const cat = p.category.trim();
        byCategory.set(cat, (byCategory.get(cat) ?? 0) + 1);
      }
      if (p.projectType) {
        const pt = p.projectType.trim();
        byProjectType.set(pt, (byProjectType.get(pt) ?? 0) + 1);
      }
      if (p.clientCompanyName) clients.add(p.clientCompanyName.trim().toLowerCase());
      const managers = p.managers ?? [];
      if (managers.length === 0) noManager += 1;
      for (const m of managers) {
        const entry = byManager.get(m.key) ?? { name: m.fullName, count: 0 };
        entry.count += 1;
        byManager.set(m.key, entry);
      }
      const h = (p as EnrichedProject).health ?? computeProjectHealth(p);
      if (h === "overdue") overdue += 1;
    }
    return { byGroup, byPhase, byCategory, byProjectType, byManager, clients: clients.size, noManager, overdue };
  }, [projects, today]);

  // ── Filter + sort ─────────────────────────────────────────────
  const sectionCounts = useMemo(() => {
    let projCount = 0;
    let amsCount = 0;
    let incompleteCount = 0;
    for (const p of projects) {
      if (p.isAms) amsCount += 1;
      else projCount += 1;
      if ((p.incompleteReasons?.length ?? 0) > 0) incompleteCount += 1;
    }
    return { projCount, amsCount, incompleteCount };
  }, [projects]);

  const filtered = useMemo(() => {
    const terms = deferredQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const list = projects.filter((p) => {
      if (section === "projects" && p.isAms) return false;
      if (section === "ams" && !p.isAms) return false;
      if (section === "incomplete" && (p.incompleteReasons?.length ?? 0) === 0) return false;
      if (filters.status !== "all" && !STATUS_GROUPS[filters.status].includes(p.status)) return false;
      if (filters.phase !== "all" && (p.currentPhase || "Discovery") !== filters.phase) return false;
      if (filters.category !== "all" && (p.category || "Uncategorized").toLowerCase() !== filters.category.toLowerCase()) return false;
      if (filters.projectType !== "all" && (p.projectType || "").toLowerCase() !== filters.projectType.toLowerCase()) return false;
      if (filters.classification !== "all" && (p.classification || "non_group") !== filters.classification) return false;
      if (filters.client !== "all" && (p.clientCompanyName || "Internal") !== filters.client) return false;
      if (filters.health !== "all") {
        const h = p.health ?? computeProjectHealth(p);
        if (h !== filters.health) return false;
      }
      if (filters.margin !== "all") {
        const info = getMarginColorInfo(p.targetMarginPercent);
        if (info.tier !== filters.margin) return false;
      }
      const managers = p.managers ?? [];
      if (filters.manager === "none" && managers.length > 0) return false;
      if (filters.manager !== "all" && filters.manager !== "none" && !managers.some((m) => m.key === filters.manager)) {
        return false;
      }
      if (terms.length === 0) return true;
      const haystack = [p.code, p.name, p.clientCompanyName, p.description, p.zohoSalesOrderRef, p.poDetails, ...managers.map((m) => m.fullName)]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return terms.every((t) => haystack.includes(t));
    });

    const endTime = (p: Project) => parseISODate(p.plannedEndDate)?.getTime() ?? Number.POSITIVE_INFINITY;
    switch (filters.sort) {
      case "name":
        list.sort((a, b) => a.name.localeCompare(b.name));
        break;
      case "end":
        list.sort((a, b) => endTime(a) - endTime(b));
        break;
      case "budget":
        list.sort((a, b) => Number(b.budgetInr ?? -1) - Number(a.budgetInr ?? -1));
        break;
      case "margin":
        list.sort((a, b) => Number(b.targetMarginPercent ?? -999) - Number(a.targetMarginPercent ?? -999));
        break;
      default:
        break; // already newest first from the server
    }
    return list;
  }, [projects, section, deferredQuery, filters.status, filters.phase, filters.category, filters.projectType, filters.classification, filters.client, filters.manager, filters.margin, filters.health, filters.sort]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safeCurrentPage = Math.min(Math.max(1, currentPage), totalPages);
  const startIndex = (safeCurrentPage - 1) * pageSize;
  const endIndex = Math.min(filtered.length, startIndex + pageSize);
  const shown = filtered.slice(startIndex, endIndex);

  const hasFilters =
    filters.q.trim() !== "" ||
    filters.status !== "all" ||
    filters.phase !== "all" ||
    filters.category !== "all" ||
    filters.classification !== "all" ||
    filters.client !== "all" ||
    filters.manager !== "all" ||
    filters.margin !== "all";

  // ── Editing managers ──────────────────────────────────────────
  const anchorRef = useRef<HTMLElement | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const editingProject = editingId ? projects.find((p) => p.id === editingId) ?? null : null;

  const openManagers = useCallback((projectId: string, anchor: HTMLElement) => {
    anchorRef.current = anchor;
    setEditingId(projectId);
  }, []);
  const closeManagers = useCallback(() => {
    setEditingId(null);
    anchorRef.current?.focus();
  }, []);

  const flash = useCallback((id: string) => {
    setFlashId(id);
    window.setTimeout(() => setFlashId((current) => (current === id ? null : current)), 1800);
  }, []);

  const saveManagers = useCallback(
    async (project: Project, next: PickedManager[]) => {
      const previous = project.managers ?? [];
      const optimistic: ProjectManagerRef[] = next.map((m, i) => ({ ...m, isLead: i === 0 }));
      setProjects((list) => list.map((p) => (p.id === project.id ? { ...p, managers: optimistic } : p)));
      setEditingId(null);

      try {
        const res = await fetch(`/api/pmt/projects/${project.id}/managers`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ managers: next.map((m) => m.key) }),
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.success) throw new Error(data?.error ?? "The change was not saved.");
        setProjects((list) =>
          list.map((p) => (p.id === project.id ? { ...p, managers: data.managers as ProjectManagerRef[] } : p))
        );
        flash(project.id);
        toast.success(
          next.length === 0 ? `PMs cleared on ${project.code}` : `PMs updated on ${project.code}`,
          {
            description:
              next.length === 0
                ? undefined
                : `${next[0].fullName} leads${next.length > 1 ? ` with ${next.length - 1} more` : ""}.`,
          }
        );
      } catch (err) {
        setProjects((list) => list.map((p) => (p.id === project.id ? { ...p, managers: previous } : p)));
        toast.error("Couldn't update the PMs", { description: (err as Error).message });
      }
    },
    [flash]
  );



  const openProject = useCallback((p: Project) => router.push(`/pmt/${p.code || p.id}`), [router]);
  const prefetchProject = useCallback((p: Project) => router.prefetch(`/pmt/${p.code || p.id}`), [router]);

  // ── Options ───────────────────────────────────────────────────
  const statusOptions: { value: StatusGroup; label: React.ReactNode }[] = [
    { value: "all", label: <SegLabel text="All" count={projects.length} /> },
    { value: "active", label: <SegLabel text="Active" count={stats.byGroup.active} /> },
    { value: "pipeline", label: <SegLabel text="Pipeline" count={stats.byGroup.pipeline} /> },
    { value: "on_hold", label: <SegLabel text="On hold" count={stats.byGroup.on_hold} /> },
    { value: "closed", label: <SegLabel text="Closed" count={stats.byGroup.closed} /> },
  ];

  const managerOptions = useMemo(
    () => [
      { value: "all", label: "All managers" },
      { value: "none", label: "No PM assigned", hint: String(stats.noManager) },
      ...[...stats.byManager.entries()]
        .sort((a, b) => a[1].name.localeCompare(b[1].name))
        .map(([key, v]) => ({ value: key, label: v.name, hint: String(v.count) })),
    ],
    [stats]
  );

  const clientNames = useMemo(() => {
    const scoped = projects.filter((p) => {
      if (section === "projects" && p.isAms) return false;
      if (section === "ams" && !p.isAms) return false;
      if (section === "incomplete" && (p.incompleteReasons?.length ?? 0) === 0) return false;
      if (filters.classification !== "all" && (p.classification || "non_group") !== filters.classification) {
        return false;
      }
      return true;
    });
    return [
      ...new Set(scoped.map((p) => p.clientCompanyName?.trim()).filter((n): n is string => Boolean(n))),
    ].sort();
  }, [projects, section, filters.classification]);

  useEffect(() => {
    if (filters.client !== "all" && filters.client !== "Internal" && !clientNames.includes(filters.client)) {
      setFilters((f) => ({ ...f, client: "all" }));
    }
  }, [clientNames, filters.client]);

  return (
    <div className="space-y-5">
      {isMyProjects ? (
        <div className="mb-6 space-y-1">
          <h1 className="text-display text-[26px] font-bold leading-tight tracking-[-0.025em] text-navy-900">
            {title || "My Projects"}
          </h1>
          <p className="text-[13.5px] leading-snug text-navy-500">
            {subtitle || `${projects.length} project${projects.length === 1 ? "" : "s"} allocated to you.`}
          </p>
        </div>
      ) : (
        <PmtHeaderTabs
          title={title || "Projects"}
          subtitle={
            subtitle ||
            `${projects.length} live project${projects.length === 1 ? "" : "s"} across ${stats.clients} client${stats.clients === 1 ? "" : "s"} — delivery, owners and timelines in one place.`
          }
          userRole={userRole}
          action={
            <div className="flex items-center gap-2">
              {userRole === "admin" && (
                <Link
                  href="/pmt/scrapped"
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg px-3 text-[13px] font-medium text-navy-500 transition-colors hover:bg-navy-900/6 hover:text-navy-900"
                >
                  <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                    <path d="M2.5 4.5h11M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5M4 4.5l.7 8.6a1 1 0 0 0 1 .9h4.6a1 1 0 0 0 1-.9l.7-8.6" />
                  </svg>
                  Scrapped
                </Link>
              )}
              {(userRole === "admin" || userRole === "pm" || userRole === "finance") && (
                <>
                  <Button
                    variant="secondary"
                    onClick={async () => {
                      const res = await fetch("/api/reports/projects/export?format=xlsx", { cache: "no-store" });
                      if (!res.ok) {
                        alert("Could not download Projects Master Report.");
                        return;
                      }
                      const blob = await res.blob();
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement("a");
                      a.href = url;
                      a.download = `projects_master_report_${new Date().toISOString().slice(0, 10)}.xlsx`;
                      a.click();
                      URL.revokeObjectURL(url);
                    }}
                  >
                    <svg className="h-4 w-4" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
                      <path d="M4 16v1a2 2 0 002 2h8a2 2 0 002-2v-1M7 10l3 3m0 0l3-3m-3 3V3" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                    Projects Report
                  </Button>
                  <Button
                    variant="secondary"
                    onClick={async () => {
                      const res = await fetch("/api/reports/billing/export?format=xlsx", { cache: "no-store" });
                      if (!res.ok) {
                        alert("Could not download Billing & Invoices report.");
                        return;
                      }
                      const blob = await res.blob();
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement("a");
                      a.href = url;
                      a.download = `billing_invoicing_report_${new Date().toISOString().slice(0, 10)}.xlsx`;
                      a.click();
                      URL.revokeObjectURL(url);
                    }}
                  >
                    <svg className="h-4 w-4" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
                      <path d="M4 16v1a2 2 0 002 2h8a2 2 0 002-2v-1M7 10l3 3m0 0l3-3m-3 3V3" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                    Billing Report
                  </Button>
                  <Button
                    variant="secondary"
                    onClick={async () => {
                      const res = await fetch("/api/reports/po-details/export?format=xlsx", { cache: "no-store" });
                      if (!res.ok) {
                        alert("Could not download PO details.");
                        return;
                      }
                      const blob = await res.blob();
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement("a");
                      a.href = url;
                      a.download = `all_po_details_${new Date().toISOString().slice(0, 10)}.xlsx`;
                      a.click();
                      URL.revokeObjectURL(url);
                    }}
                  >
                    <svg className="h-4 w-4" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
                      <path d="M4 16v1a2 2 0 002 2h8a2 2 0 002-2v-1M7 10l3 3m0 0l3-3m-3 3V3" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                    Download PO Details
                  </Button>
                </>
              )}
              {(userRole === "admin" || userRole === "pm") && (
                <Button data-guide="project:new" onClick={() => router.push('/pmt/new')}>
                  <svg className="h-4 w-4" viewBox="0 0 20 20" fill="currentColor" aria-hidden>
                    <path fillRule="evenodd" d="M10 3a1 1 0 011 1v5h5a1 1 0 110 2h-5v5a1 1 0 11-2 0v-5H4a1 1 0 110-2h5V4a1 1 0 011-1z" clipRule="evenodd" />
                  </svg>
                  New project
                  <kbd className="ml-1 hidden rounded border border-white/25 px-1 font-mono text-[10px] leading-4 text-white/70 sm:inline">N</kbd>
                </Button>
              )}
            </div>
          }
        />
      )}

      {/* ── Snapshot — each tile is also a filter ── */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        <KpiTile
          label="All projects"
          value={projects.length}
          hint={`${stats.clients} clients`}
          active={filters.status === "all" && filters.manager === "all"}
          onClick={() => setFilters((f) => ({ ...f, status: "all", manager: "all" }))}
          icon={<path d="M2.5 5.5a1.5 1.5 0 0 1 1.5-1.5h3l1.5 1.5H14a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 13z" />}
        />
        <KpiTile
          label="In delivery"
          value={stats.byGroup.active}
          hint={projects.length ? `${Math.round((stats.byGroup.active / projects.length) * 100)}% of portfolio` : "—"}
          tone="positive"
          active={filters.status === "active"}
          onClick={() => update("status", filters.status === "active" ? "all" : "active")}
          icon={<path d="M3 9.5 7 13l7-9" />}
        />
        <KpiTile
          label="Pipeline"
          value={stats.byGroup.pipeline}
          hint="Initiated & planning"
          tone="info"
          active={filters.status === "pipeline"}
          onClick={() => update("status", filters.status === "pipeline" ? "all" : "pipeline")}
          icon={<path d="M3 4.5h12M5 9h8M7 13.5h4" />}
        />
        <KpiTile
          label="Overdue"
          value={stats.overdue}
          hint={`${stats.byGroup.on_hold} on hold`}
          tone={stats.overdue > 0 ? "critical" : "default"}
          active={filters.health === "overdue"}
          onClick={() => update("health", filters.health === "overdue" ? "all" : "overdue")}
          icon={<><circle cx="9" cy="9" r="6" /><path d="M9 5.5V9l2.2 1.6" /></>}
        />
        <KpiTile
          label="No PM assigned"
          value={stats.noManager}
          hint={stats.noManager ? "Needs an owner" : "Every project has one"}
          tone={stats.noManager > 0 ? "warning" : "positive"}
          active={filters.manager === "none"}
          onClick={() => update("manager", filters.manager === "none" ? "all" : "none")}
          icon={<><circle cx="9" cy="6.5" r="2.6" /><path d="M4 15c.6-2.6 2.6-4 5-4s4.4 1.4 5 4" /></>}
        />
      </div>

      {/* ── Toolbar ── */}
      <div className="flex flex-col gap-3 rounded-xl border border-navy-900/8 bg-surface p-3 shadow-xs xl:flex-row xl:items-center">
        <div className="relative w-full xl:w-72 xl:shrink-0">
          <svg aria-hidden viewBox="0 0 16 16" className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-navy-300" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
            <circle cx="7" cy="7" r="4.5" />
            <path d="m10.5 10.5 3 3" />
          </svg>
          <input
            ref={searchRef}
            type="search"
            value={filters.q}
            onChange={(e) => update("q", e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && update("q", "")}
            placeholder="Search projects, clients, PMs…"
            aria-label="Search projects"
            className={cn(
              "h-9 w-full rounded-lg border border-navy-900/12 bg-surface-2 pl-9 pr-9 text-[13px] text-navy-900",
              "placeholder:text-navy-300 transition-[border-color,background,box-shadow] duration-200",
              "focus:border-navy-700 focus:bg-surface focus:shadow-[0_0_0_3px_rgb(33_47_96_/_0.12)] focus:outline-none",
              "[&::-webkit-search-cancel-button]:hidden"
            )}
          />
          {filters.q ? (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => update("q", "")}
              className="absolute right-2 top-1/2 -translate-y-1/2 cursor-pointer rounded-md p-1 text-navy-300 transition-colors hover:bg-navy-900/6 hover:text-navy-700"
            >
              <svg viewBox="0 0 16 16" className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <path d="M4 4l8 8M12 4l-8 8" />
              </svg>
            </button>
          ) : (
            <kbd className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 rounded border border-navy-900/12 bg-surface px-1.5 font-mono text-[10px] leading-4 text-navy-300">
              /
            </kbd>
          )}
        </div>

        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
        <div className="-mx-1 max-w-full overflow-x-auto px-1">
          <SegmentedControl size="sm" options={statusOptions} value={filters.status} onChange={(v) => update("status", v)} />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Combobox
            className="w-[132px] xl:w-[150px]"
            value={filters.phase}
            onChange={(v) => update("phase", v)}
            placeholder="All phases"
            searchThreshold={99}
            options={[
              { value: "all", label: "All phases" },
              ...PHASES.map((ph) => ({ value: ph, label: ph, hint: String(stats.byPhase.get(ph) ?? 0) })),
            ]}
          />
          <Combobox
            className="w-[130px]"
            value={filters.category}
            onChange={(v) => {
              update("category", v);
              if (v !== "all") {
                const types = getTypesForCategory(v);
                if (!types.includes(filters.projectType)) {
                  update("projectType", "all");
                }
              }
            }}
            placeholder="All categories"
            searchThreshold={99}
            options={[
              { value: "all", label: "All categories" },
              ...Array.from(new Set([...ALL_CATEGORIES, ...Array.from(stats.byCategory.keys())]))
                .sort()
                .map((c) => ({ value: c, label: c, hint: String(stats.byCategory.get(c) ?? 0) })),
            ]}
          />
          <Combobox
            className="w-[145px]"
            value={filters.projectType}
            onChange={(v) => update("projectType", v)}
            placeholder="All types"
            searchThreshold={99}
            options={[
              { value: "all", label: "All types" },
              ...getTypesForCategory(filters.category !== "all" ? filters.category : null).map((t) => ({
                value: t,
                label: t,
                hint: String(stats.byProjectType.get(t) ?? 0),
              })),
            ]}
          />
          <Combobox
            className="w-[125px]"
            value={filters.classification}
            onChange={(v) => update("classification", v)}
            placeholder="All classes"
            searchThreshold={99}
            options={[
              { value: "all", label: "All classes" },
              { value: "group", label: "Group" },
              { value: "non_group", label: "Non-Group" },
            ]}
          />
          <Combobox
            className="w-[132px] xl:w-[150px]"
            value={filters.client}
            onChange={(v) => update("client", v)}
            placeholder="All clients"
            searchThreshold={5}
            options={[
              { value: "all", label: "All clients" },
              { value: "Internal", label: "Internal" },
              ...clientNames.map(c => ({ value: c, label: c })),
            ]}
          />
          <Combobox
            className="w-[172px] xl:w-[190px]"
            value={filters.manager}
            onChange={(v) => update("manager", v)}
            placeholder="All managers"
            searchPlaceholder="Find a PM…"
            options={managerOptions}
          />
          <Combobox
            className="w-[140px] xl:w-[155px]"
            value={filters.margin}
            onChange={(v) => update("margin", v)}
            placeholder="All margins"
            searchThreshold={99}
            options={[
              { value: "all", label: "All margins" },
              { value: "green", label: "🟢 Green (≥25%)" },
              { value: "yellow", label: "🟡 Yellow (15–24%)" },
              { value: "orange", label: "🟠 Orange (5–14%)" },
              { value: "red", label: "🔴 Red (<5%)" },
            ]}
          />
          <Combobox
            className="w-[140px] xl:w-[155px]"
            value={filters.health}
            onChange={(v) => update("health", v)}
            placeholder="All health"
            searchThreshold={99}
            options={[
              { value: "all", label: "All health" },
              { value: "on_track", label: "🟢 On Track" },
              { value: "delayed", label: "🟡 Delayed" },
              { value: "overdue", label: "🔴 Overdue" },
              { value: "closed", label: "⚫ Closed" },
            ]}
          />
        </div>
        </div>
      </div>

      {/* ── Section Switcher: Projects | AMS | Incomplete Info ── */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex items-center rounded-xl bg-neutral-100 p-1 gap-1">
          {(
            [
              { id: "projects", label: "Projects", count: sectionCounts.projCount },
              { id: "ams", label: "AMS", count: sectionCounts.amsCount },
              { id: "incomplete", label: "Incomplete Info", count: sectionCounts.incompleteCount },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setSection(tab.id);
                setCurrentPage(1);
              }}
              className={cn(
                "px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors cursor-pointer flex items-center gap-1.5",
                section === tab.id
                  ? "bg-navy-900 text-white shadow-xs"
                  : "text-navy-600 hover:text-navy-900 hover:bg-white/70"
              )}
            >
              <span>{tab.label}</span>
              <span
                className={cn(
                  "px-1.5 py-0.2 rounded-full text-[10px] font-bold tabular-nums",
                  section === tab.id
                    ? "bg-white/20 text-white"
                    : tab.id === "incomplete" && tab.count > 0
                    ? "bg-amber-100 text-amber-800"
                    : "bg-navy-900/10 text-navy-700"
                )}
              >
                {tab.count}
              </span>
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {section === "incomplete" && (
            <>
              <Button
                variant="secondary"
                loading={exportingIncomplete === "xlsx"}
                disabled={exportingIncomplete !== null}
                onClick={() => void exportIncomplete("xlsx")}
                title="Download Excel workbook with project details & missing info checklist"
              >
                <svg className="h-4 w-4 mr-1.5" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3.5 13.5v2A1.5 1.5 0 0 0 5 17h10a1.5 1.5 0 0 0 1.5-1.5v-2M10 3.5v9M7 9.5l3 3.5 3-3.5" />
                </svg>
                Export Excel
              </Button>
              <Button
                variant="secondary"
                loading={exportingIncomplete === "csv"}
                disabled={exportingIncomplete !== null}
                onClick={() => void exportIncomplete("csv")}
                title="Download CSV with project details & missing info checklist"
              >
                Export CSV
              </Button>
            </>
          )}
          {canManagePMs && (
            <Button
              variant="secondary"
              onClick={() => {
                setTransferSelected(new Set());
                setTransferSearch("");
                setTransferError("");
                setTransferTargetAms(section !== "ams");
                setShowTransferAms(true);
              }}
            >
              Transfer to AMS
            </Button>
          )}
        </div>
      </div>

      {/* ── Result line ── */}
      <div className="-mb-1 flex min-h-8 items-center justify-between px-1 text-[12.5px] text-navy-400 flex-wrap gap-2">
        <div className="flex items-center gap-3">
          <span>
            {hasFilters ? (
              <>
                <span className="font-semibold text-navy-700">{filtered.length}</span> of {projects.length} projects
              </>
            ) : (
              <>
                <span className="font-semibold text-navy-700">{projects.length}</span> projects
              </>
            )}
          </span>

          {/* Margin Health Legend */}
          <div className="hidden lg:flex items-center gap-1.5 text-[11px] font-medium pl-3 border-l border-navy-900/10">
            <span className="text-navy-400 text-[10.5px] uppercase font-semibold">Margin:</span>
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-green-50 text-green-800 border border-green-200 text-[10.5px] font-bold" title="Target Margin ≥ 25% (Healthy)">
              <span className="w-1.5 h-1.5 rounded-full bg-green-500" /> ≥25%
            </span>
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-yellow-50 text-yellow-800 border border-yellow-200 text-[10.5px] font-bold" title="Target Margin 15% – 24% (Moderate)">
              <span className="w-1.5 h-1.5 rounded-full bg-yellow-500" /> 15–24%
            </span>
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-orange-50 text-orange-800 border border-orange-200 text-[10.5px] font-bold" title="Target Margin 5% – 14% (Low)">
              <span className="w-1.5 h-1.5 rounded-full bg-orange-500" /> 5–14%
            </span>
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-red-50 text-red-800 border border-red-200 text-[10.5px] font-bold" title="Target Margin < 5% (Critical)">
              <span className="w-1.5 h-1.5 rounded-full bg-red-500" /> &lt;5%
            </span>
          </div>
        </div>
        <span className="flex items-center gap-2">
          {hasFilters && (
            <button
              type="button"
              onClick={() => {
                setFilters((f) => ({ ...DEFAULT_FILTERS, sort: f.sort }));
                setCurrentPage(1);
              }}
              className="cursor-pointer rounded-md px-2 py-1 font-semibold text-navy-600 transition-colors hover:bg-navy-900/6 hover:text-navy-900"
            >
              Clear filters
            </button>
          )}
          <span className="text-navy-300">Sort</span>
          <Combobox
            className="h-8 w-[150px] text-[12.5px]"
            value={filters.sort}
            onChange={(v) => update("sort", v as SortKey)}
            searchThreshold={99}
            aria-label="Sort projects"
            options={[
              { value: "recent", label: "Newest first" },
              { value: "name", label: "Name A–Z" },
              { value: "end", label: "Ending soonest" },
              { value: "budget", label: "Largest order value" },
              { value: "margin", label: "Highest margin" },
            ]}
          />
        </span>
      </div>

      {/* ── The list ── */}
      {projects.length === 0 ? (
        <EmptyState
          title={isMyProjects ? "No projects allocated" : "No projects yet"}
          description={
            isMyProjects
              ? "You are not currently staffed on any project. Contact your project manager or team lead to be allocated."
              : "Create the first one, or import sales orders and they will appear here."
          }
          action={
            isMyProjects ? undefined : (
              <Button onClick={() => router.push('/pmt/new')}>New project</Button>
            )
          }
          icon={<svg viewBox="0 0 18 18" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="1.6"><path d="M2.5 5.5a1.5 1.5 0 0 1 1.5-1.5h3l1.5 1.5H14a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 13z" /></svg>}
        />
      ) : filtered.length === 0 ? (
        <EmptyState
          title="Nothing matches"
          description={filters.q ? <>No project matches &ldquo;{filters.q}&rdquo; with these filters.</> : "No project matches these filters."}
          action={
            <Button variant="secondary" onClick={() => setFilters((f) => ({ ...DEFAULT_FILTERS, sort: f.sort }))}>
              Clear filters
            </Button>
          }
          icon={<svg viewBox="0 0 16 16" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><circle cx="7" cy="7" r="4.5" /><path d="m10.5 10.5 3 3" /></svg>}
        />
      ) : (
        <div className="overflow-x-auto rounded-xl border border-navy-900/8 bg-surface shadow-xs">
          <table className="w-full table-fixed min-w-[1260px] border-separate border-spacing-0 text-sm">
            <thead>
               <tr>
                {[
                  ["Project", "w-[250px]"],
                  ["Client", "w-[130px]"],
                  ["Phase", "w-[95px]"],
                  ["Class", "w-[85px]"],
                  ["Category & Type", "w-[140px]"],
                  ["Status", "w-[95px]"],
                  ["Project managers", "w-[140px]"],
                  ["Start & End Date", "w-[130px]"],
                  ["Order Value", "text-right w-[110px]"],
                  ["Balance", "text-right w-[110px]"],
                  ["Target Cost / Margin", "text-right w-[140px]"],
                ].map(([label, cls], i, all) => (
                  <th
                    key={label}
                    scope="col"
                    className={cn(
                      "sticky -top-6 z-10 border-b border-navy-900/10 bg-surface-2 px-4 py-2.5 text-left",
                      "whitespace-nowrap text-[11px] font-semibold uppercase tracking-[0.07em] text-navy-500",
                      i === 0 && "rounded-tl-xl",
                      i === all.length - 1 && "rounded-tr-xl",
                      cls
                    )}
                  >
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map((p) => (
                <ProjectRow
                  key={p.id}
                  project={p}
                  today={today}
                  flash={flashId === p.id}
                  editing={editingId === p.id}
                  canManagePMs={canManagePMs}
                  onOpen={(proj) => {
                    if (section === "incomplete") setSelectedIncomplete(proj);
                    else openProject(proj);
                  }}
                  showMissingInfo={section === "incomplete"}
                  onPrefetch={prefetchProject}
                  onEditManagers={openManagers}
                />
              ))}
            </tbody>
          </table>
          {/* ── Structured Pagination Bar ── */}
          <div className="flex flex-col sm:flex-row items-center justify-between gap-4 border-t border-navy-900/10 px-4 py-3 bg-surface-2/60 rounded-b-xl">
            {/* Left: Showing range */}
            <div className="text-[12.5px] text-navy-500 font-medium">
              {filtered.length === 0 ? (
                "No projects to display"
              ) : (
                <>
                  Showing <span className="font-semibold text-navy-800">{startIndex + 1}</span>–<span className="font-semibold text-navy-800">{endIndex}</span> of <span className="font-semibold text-navy-800">{filtered.length}</span> projects
                </>
              )}
            </div>

            {/* Center: Page Controls */}
            {totalPages > 1 && (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                  disabled={safeCurrentPage === 1}
                  aria-label="Previous page"
                  className={cn(
                    "inline-flex h-8 items-center gap-1 rounded-lg border px-2.5 text-[12px] font-semibold transition-colors",
                    safeCurrentPage === 1
                      ? "border-navy-900/6 bg-transparent text-navy-300 cursor-not-allowed"
                      : "border-navy-900/12 bg-surface text-navy-700 hover:bg-navy-900/6 hover:text-navy-900 active:bg-navy-900/10 shadow-2xs"
                  )}
                >
                  <svg className="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M10 12L6 8l4-4" />
                  </svg>
                  Previous
                </button>

                {/* Number buttons with ellipsis */}
                {getPageNumbers(safeCurrentPage, totalPages).map((p, idx) =>
                  p === "..." ? (
                    <span key={`ellipsis-${idx}`} className="px-2 text-navy-400 font-medium select-none">
                      …
                    </span>
                  ) : (
                    <button
                      key={`page-${p}`}
                      type="button"
                      onClick={() => setCurrentPage(p as number)}
                      aria-current={safeCurrentPage === p ? "page" : undefined}
                      className={cn(
                        "inline-flex h-8 w-8 items-center justify-center rounded-lg text-[12px] font-bold tabular-nums transition-colors shadow-2xs",
                        safeCurrentPage === p
                          ? "bg-navy-900 text-white shadow-sm"
                          : "border border-navy-900/12 bg-surface text-navy-700 hover:bg-navy-900/6 hover:text-navy-900"
                      )}
                    >
                      {p}
                    </button>
                  )
                )}

                <button
                  type="button"
                  onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                  disabled={safeCurrentPage === totalPages}
                  aria-label="Next page"
                  className={cn(
                    "inline-flex h-8 items-center gap-1 rounded-lg border px-2.5 text-[12px] font-semibold transition-colors",
                    safeCurrentPage === totalPages
                      ? "border-navy-900/6 bg-transparent text-navy-300 cursor-not-allowed"
                      : "border-navy-900/12 bg-surface text-navy-700 hover:bg-navy-900/6 hover:text-navy-900 active:bg-navy-900/10 shadow-2xs"
                  )}
                >
                  Next
                  <svg className="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M6 4l4 4-4 4" />
                  </svg>
                </button>
              </div>
            )}

            {/* Right: Page size selector */}
            <div className="flex items-center gap-2 text-[12px] text-navy-500 font-medium">
              <span>Per page:</span>
              <select
                value={pageSize}
                onChange={(e) => {
                  setPageSize(Number(e.target.value));
                  setCurrentPage(1);
                }}
                aria-label="Projects per page"
                className="h-8 rounded-lg border border-navy-900/15 bg-surface px-2.5 text-[12px] font-semibold text-navy-800 shadow-2xs focus:border-navy-900 focus:outline-none"
              >
                {PAGE_SIZE_OPTIONS.map((size) => (
                  <option key={size} value={size}>
                    {size}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>
      )}

      {/* ── One manager editor for the whole table ── */}
      <DropdownPanel
        anchorRef={anchorRef}
        open={Boolean(editingProject)}
        onClose={closeManagers}
        align="left"
        width={380}
        estimatedHeight={460}
        role="dialog"
        label="Project managers"
      >
        {editingProject && (
          <ManagersEditor project={editingProject} onCancel={closeManagers} onSave={saveManagers} />
        )}
      </DropdownPanel>

      {/* ── Transfer to AMS Modal (portaled to body so it centers on screen) ── */}
      {showTransferAms && typeof document !== "undefined" && createPortal(
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-navy-950/50 backdrop-blur-xs p-4">
          <div className="bg-white rounded-2xl max-w-lg w-full p-6 shadow-2xl border border-navy-900/10 space-y-4">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h2 className="text-lg font-bold text-navy-900">
                  {transferTargetAms ? "Transfer Projects to AMS" : "Move AMS Projects to Delivery"}
                </h2>
                <p className="text-xs text-navy-500 mt-0.5">
                  {transferTargetAms
                    ? "Select existing projects to move into the AMS section (MSR, Tickets, Billing)."
                    : "Select AMS projects to move back to standard Projects."}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowTransferAms(false)}
                className="text-navy-400 hover:text-navy-700 text-sm font-semibold cursor-pointer"
              >
                ✕
              </button>
            </div>

            <div className="flex items-center gap-2">
              <div className="inline-flex rounded-lg bg-neutral-100 p-0.5 text-xs font-semibold">
                <button
                  type="button"
                  onClick={() => {
                    setTransferTargetAms(true);
                    setTransferSelected(new Set());
                    setTransferError("");
                  }}
                  className={cn(
                    "px-2.5 py-1 rounded-md transition-colors cursor-pointer",
                    transferTargetAms ? "bg-navy-900 text-white" : "text-navy-600 hover:text-navy-900"
                  )}
                >
                  To AMS ({sectionCounts.projCount})
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setTransferTargetAms(false);
                    setTransferSelected(new Set());
                    setTransferError("");
                  }}
                  className={cn(
                    "px-2.5 py-1 rounded-md transition-colors cursor-pointer",
                    !transferTargetAms ? "bg-navy-900 text-white" : "text-navy-600 hover:text-navy-900"
                  )}
                >
                  From AMS ({sectionCounts.amsCount})
                </button>
              </div>
              <input
                type="search"
                value={transferSearch}
                onChange={(e) => setTransferSearch(e.target.value)}
                placeholder="Search code, name, or client..."
                className="flex-1 h-8 px-2.5 text-xs rounded-lg border border-neutral-200 focus:border-navy-700 focus:outline-none"
              />
            </div>

            {transferError && (
              <div className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs font-medium text-red-700">
                {transferError}
              </div>
            )}

            <div className="max-h-72 overflow-y-auto divide-y divide-neutral-100 border border-neutral-200 rounded-xl">
              {(() => {
                const q = transferSearch.trim().toLowerCase();
                const candidates = projects.filter((p) => {
                  if (transferTargetAms ? p.isAms : !p.isAms) return false;
                  if (!q) return true;
                  return (
                    (p.code || "").toLowerCase().includes(q) ||
                    (p.name || "").toLowerCase().includes(q) ||
                    (p.clientCompanyName || "").toLowerCase().includes(q)
                  );
                });
                if (candidates.length === 0) {
                  return (
                    <div className="px-4 py-8 text-center text-xs text-navy-400">
                      No matching projects found.
                    </div>
                  );
                }
                return candidates.map((p) => {
                  const checked = transferSelected.has(p.id);
                  return (
                    <label
                      key={p.id}
                      className="flex items-center gap-3 px-3 py-2.5 hover:bg-neutral-50 cursor-pointer text-xs"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) => {
                          setTransferSelected((prev) => {
                            const next = new Set(prev);
                            if (e.target.checked) next.add(p.id);
                            else next.delete(p.id);
                            return next;
                          });
                        }}
                        className="rounded border-neutral-300"
                      />
                      <span className="font-mono text-[11px] font-semibold text-navy-600 shrink-0">
                        {p.code}
                      </span>
                      <span className="font-medium text-navy-900 truncate flex-1">{p.name}</span>
                      <span className="text-[11px] text-navy-400 shrink-0">
                        {p.clientCompanyName || "Internal"}
                      </span>
                    </label>
                  );
                });
              })()}
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-neutral-100">
              <Button variant="secondary" onClick={() => setShowTransferAms(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                disabled={transferSelected.size === 0 || transferBusy}
                loading={transferBusy}
                onClick={async () => {
                  setTransferBusy(true);
                  setTransferError("");
                  try {
                    const res = await fetch(withBase("/api/pmt/projects/ams"), {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({
                        projectIds: Array.from(transferSelected),
                        isAms: transferTargetAms,
                      }),
                    });
                    const data = await res.json().catch(() => ({}));
                    if (res.ok) {
                      setProjects((prev) =>
                        prev.map((p) =>
                          transferSelected.has(p.id) ? { ...p, isAms: transferTargetAms } : p
                        )
                      );
                      toast.success(
                        transferTargetAms
                          ? `Transferred ${transferSelected.size} project(s) to AMS.`
                          : `Moved ${transferSelected.size} project(s) back to Projects.`
                      );
                      setShowTransferAms(false);
                      setSection(transferTargetAms ? "ams" : "projects");
                      setCurrentPage(1);
                      router.refresh();
                    } else {
                      const msg = data.error || "Failed to update AMS status.";
                      setTransferError(msg);
                      toast.error(msg);
                    }
                  } catch (err) {
                    const msg = err instanceof Error ? err.message : "Network error updating AMS status.";
                    setTransferError(msg);
                    toast.error(msg);
                  } finally {
                    setTransferBusy(false);
                  }
                }}
              >
                {transferTargetAms ? "Transfer" : "Move"} {transferSelected.size > 0 ? `(${transferSelected.size})` : ""}{" "}
                {transferTargetAms ? "to AMS" : "to Projects"}
              </Button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* ── Missing Info Checklist Modal (portaled to body so it centers on screen) ── */}
      {selectedIncomplete && typeof document !== "undefined" && createPortal(
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-navy-950/50 backdrop-blur-xs p-4">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl border border-navy-900/10 space-y-4">
            <div className="flex items-start justify-between gap-2">
              <div>
                <span className="font-mono text-[11px] font-semibold px-2 py-0.5 rounded bg-navy-900/6 text-navy-700">
                  {selectedIncomplete.code}
                </span>
                <h2 className="text-base font-bold text-navy-900 mt-1.5">
                  {cleanProjectName(selectedIncomplete.name, selectedIncomplete.code)}
                </h2>
                <p className="text-xs text-navy-500 mt-0.5">
                  Missing information required for complete project setup:
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedIncomplete(null)}
                className="text-navy-400 hover:text-navy-700 text-sm font-semibold cursor-pointer"
              >
                ✕
              </button>
            </div>

            <ul className="space-y-2">
              {(selectedIncomplete.incompleteReasons ?? []).map((reason) => {
                const detail =
                  reason === "No Invoicing Details"
                    ? "Add a Sales Order number, Order Value (₹), or at least one invoice."
                    : reason === "No Non-PM Resources"
                    ? "Allocate team members apart from the Project Manager under Team & Resources."
                    : reason === "Allocation Not Set"
                    ? "One or more allocated team members have 0% or unset allocation."
                    : reason === "No Target Margin"
                    ? "Set a Target Margin % or Target Cost for margin tracking."
                    : "Complete this field in project settings.";
                return (
                  <li
                    key={reason}
                    className="rounded-xl border border-amber-200 bg-amber-50/70 p-3 text-xs"
                  >
                    <div className="font-bold text-amber-900 flex items-center gap-1.5">
                      <span>⚠</span>
                      <span>{reason}</span>
                    </div>
                    <p className="text-amber-800/90 mt-0.5 leading-relaxed">{detail}</p>
                  </li>
                );
              })}
            </ul>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-neutral-100">
              <Button variant="secondary" onClick={() => setSelectedIncomplete(null)}>
                Close
              </Button>
              <Link
                href={`/pmt/${selectedIncomplete.id}/edit`}
                className="inline-flex items-center px-3.5 py-2 text-xs font-semibold rounded-lg bg-navy-900 text-white hover:bg-navy-800 transition-colors"
              >
                Edit Project →
              </Link>
              <Link
                href={`/pmt/${selectedIncomplete.id}`}
                className="inline-flex items-center px-3.5 py-2 text-xs font-semibold rounded-lg border border-navy-200 text-navy-700 hover:bg-navy-50 transition-colors"
              >
                Open Project
              </Link>
            </div>
          </div>
        </div>,
        document.body
      )}

      <Toaster />
    </div>
  );
}

// ─── Pieces ─────────────────────────────────────────────────────

function SegLabel({ text, count }: { text: string; count: number }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      {text}
      <span className="rounded-[5px] bg-navy-900/6 px-1 text-[10.5px] tabular-nums text-navy-400">{count}</span>
    </span>
  );
}

function KpiTile({
  label,
  value,
  hint,
  icon,
  tone = "default",
  active,
  onClick,
}: {
  label: string;
  value: number;
  hint: string;
  icon: React.ReactNode;
  tone?: "default" | "positive" | "info" | "warning" | "critical";
  active: boolean;
  onClick: () => void;
}) {
  const toneClass = {
    default: "bg-navy-900/6 text-navy-600",
    positive: "bg-success-bg text-success",
    info: "bg-info-bg text-info",
    warning: "bg-warning-bg text-warning",
    critical: "bg-danger-bg text-danger",
  }[tone];

  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "group relative flex cursor-pointer items-start justify-between gap-3 overflow-hidden rounded-xl border bg-surface p-4 text-left",
        "shadow-xs transition-[border-color,box-shadow,transform] duration-200 ease-[var(--ease-out-soft)]",
        "hover:-translate-y-px hover:shadow-md active:translate-y-0",
        active ? "border-navy-700/60 shadow-[0_0_0_3px_rgb(33_47_96_/_0.08)]" : "border-navy-900/8 hover:border-navy-900/16"
      )}
    >
      <span className="min-w-0">
        <span className="block whitespace-nowrap text-[11px] font-semibold uppercase tracking-[0.08em] text-navy-400">{label}</span>
        <span data-numeric className="text-display mt-1.5 block text-[26px] font-bold leading-none tracking-[-0.02em] text-navy-900">
          {value}
        </span>
        <span className="mt-1.5 block truncate text-[11.5px] text-navy-400">{hint}</span>
      </span>
      <span className={cn("hidden h-8 w-8 shrink-0 place-items-center rounded-lg transition-transform duration-200 group-hover:scale-105 sm:grid lg:hidden xl:grid", toneClass)}>
        <svg viewBox="0 0 18 18" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          {icon}
        </svg>
      </span>
      {active && <span aria-hidden className="absolute inset-x-0 bottom-0 h-[2px] bg-red-600" />}
    </button>
  );
}

const ProjectRow = memo(function ProjectRow({
  project: p,
  today,
  flash,
  editing,
  canManagePMs,
  showMissingInfo,
  onOpen,
  onPrefetch,
  onEditManagers,
}: {
  project: Project;
  today: Date;
  flash: boolean;
  editing: boolean;
  canManagePMs: boolean;
  showMissingInfo?: boolean;
  onOpen: (p: Project) => void;
  onPrefetch: (p: Project) => void;
  onEditManagers: (projectId: string, anchor: HTMLElement) => void;
}) {
  const prefetched = useRef(false);
  const phase = p.currentPhase || "Discovery";
  const phaseIndex = Math.max(0, PHASES.indexOf(phase));
  const timeline = timelineFor(p, today);
  const href = `/pmt/${p.code || p.id}`;

  const cell = "border-b border-navy-900/6 px-4 py-3 align-middle";

  return (
    <tr
      onClick={(e) => {
        if ((e.target as HTMLElement).closest("a,button")) return;
        if (window.getSelection()?.toString()) return; // selecting text, not opening
        onOpen(p);
      }}
      onMouseEnter={() => {
        if (prefetched.current) return;
        prefetched.current = true;
        onPrefetch(p);
      }}
      className={cn(
        "group cursor-pointer transition-colors duration-150 hover:bg-navy-50/60 [&:last-child>td]:border-b-0",
        flash && "animate-[row-flash_1.8s_var(--ease-out-soft)_both]"
      )}
    >
      {/* Project */}
      <td className={cn(cell, "relative")}>
        <span aria-hidden className="absolute inset-y-2 left-0 w-[3px] origin-center scale-y-0 rounded-r bg-red-600 transition-transform duration-200 ease-[var(--ease-out-soft)] group-hover:scale-y-100" />
        <div className="flex min-w-0 items-start gap-2.5">
          <CodeChip className="mt-0.5 shrink-0">{p.code}</CodeChip>
          <div className="min-w-0">
            <Link
              href={href}
              prefetch={false}
              className="block font-semibold text-navy-900 break-words underline-offset-2 transition-colors hover:text-navy-700 hover:underline"
            >
              {cleanProjectName(p.name, p.code)}
            </Link>
            <p className="mt-0.5 line-clamp-2 text-[12px] text-navy-400">{cleanProjectDesc(p.description, p.code) || "No description"}</p>
            {(p.zohoSalesOrderRef || p.poDetails) && (
              <div className="mt-1.5 flex items-center gap-1.5 flex-wrap">
                {p.zohoSalesOrderRef && (
                  <span
                    className="inline-flex items-center gap-1 rounded bg-navy-50/90 px-1.5 py-0.5 font-mono text-[11px] text-navy-700 border border-navy-200/70"
                    title={`Zoho Sales Order No: ${p.zohoSalesOrderRef}`}
                  >
                    <span className="font-sans text-[9.5px] font-bold uppercase tracking-wider text-navy-400">SO:</span>
                    <span className="font-medium">{p.zohoSalesOrderRef}</span>
                  </span>
                )}
                {p.poDetails && (
                  <span
                    className="inline-flex items-center gap-1 rounded bg-amber-50/90 px-1.5 py-0.5 font-mono text-[11px] text-amber-900 border border-amber-200/70"
                    title={`PO Details: ${p.poDetails}`}
                  >
                    <span className="font-sans text-[9.5px] font-bold uppercase tracking-wider text-amber-700">PO:</span>
                    <span className="truncate max-w-[140px] font-medium">{p.poDetails}</span>
                  </span>
                )}
              </div>
            )}
            {/* Health, AMS & Incomplete Info Badges */}
            {(() => {
              const ep = p as Project & {
                health?: ProjectHealth;
                incompleteReasons?: string[];
                ticketCount?: number;
                msrCount?: number;
              };
              const h = ep.health ?? computeProjectHealth(p);
              const hm = HEALTH_META[h];
              return (
                <div className="mt-1.5 flex items-center gap-1.5 flex-wrap">
                  <span className={cn("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold", hm.badgeClass)}>
                    <span className={cn("h-1.5 w-1.5 rounded-full", hm.dotClass)} />
                    {hm.label}
                  </span>
                  {p.isAms && (
                    <>
                      <span className="inline-flex items-center rounded-full bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-indigo-700 ring-1 ring-indigo-600/20">
                        AMS
                      </span>
                      <span className="inline-flex items-center rounded bg-neutral-100 px-1.5 py-0.5 text-[10px] font-medium text-navy-600">
                        Tickets: {ep.ticketCount ?? 0}
                      </span>
                      <span className="inline-flex items-center rounded bg-neutral-100 px-1.5 py-0.5 text-[10px] font-medium text-navy-600">
                        MSR/Docs: {ep.msrCount ?? 0}
                      </span>
                    </>
                  )}
                  {showMissingInfo && (ep.incompleteReasons ?? []).map((reason) => (
                    <span
                      key={reason}
                      className="inline-flex items-center rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 border border-amber-200/80"
                    >
                      ⚠ {reason}
                    </span>
                  ))}
                </div>
              );
            })()}
          </div>
        </div>
      </td>

      {/* Client */}
      <td className={cell}>
        <span className={cn("block max-w-[180px] break-words text-[13px]", p.clientCompanyName ? "font-medium text-navy-700" : "text-navy-300")}>
          {p.clientCompanyName || "Internal"}
        </span>
      </td>

      {/* Phase */}
      <td className={cell}>
        <div className="w-[104px]">
          <span className="text-[12.5px] font-semibold text-navy-800">{phase}</span>
          <div className="mt-1.5 flex gap-[3px]" aria-label={`Phase ${phaseIndex + 1} of ${PHASES.length}`}>
            {PHASES.map((ph, i) => (
              <span
                key={ph}
                className={cn("h-1 flex-1 rounded-full", i <= phaseIndex ? "bg-navy-700" : "bg-navy-900/10")}
              />
            ))}
          </div>
        </div>
      </td>

      {/* Classification */}
      <td className={cell}>
        <span className={cn(
          "inline-flex items-center rounded-md px-2 py-1 text-[11px] font-bold uppercase tracking-wide ring-1 ring-inset",
          p.classification === 'group' ? "bg-emerald-50 text-emerald-700 ring-emerald-600/20" : "bg-orange-50 text-orange-700 ring-orange-600/20"
        )}>
          {p.classification === 'group' ? 'Group' : 'Non-Group'}
        </span>
      </td>

      {/* Category & Type */}
      <td className={cell}>
        <div className="flex flex-col gap-1 items-start min-w-0">
          {p.category ? (
            <span className={cn(
              "inline-flex items-center rounded-md px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide ring-1 ring-inset",
              p.category.toUpperCase() === "SAP" ? "bg-indigo-50 text-indigo-700 ring-indigo-600/20" :
              p.category.toUpperCase().includes("SOFTWARE") ? "bg-blue-50 text-blue-700 ring-blue-700/20" :
              p.category.toUpperCase().includes("SUPPORT") ? "bg-teal-50 text-teal-700 ring-teal-700/20" :
              p.category.toUpperCase().includes("INFRA") ? "bg-purple-50 text-purple-700 ring-purple-600/20" :
              p.category.toUpperCase().includes("ZOHO") ? "bg-emerald-50 text-emerald-700 ring-emerald-600/20" :
              p.category.toUpperCase().includes("MANAGED") ? "bg-amber-50 text-amber-700 ring-amber-600/20" :
              (p.category.toUpperCase() === "LICENCE" || p.category.toUpperCase() === "LICENSE") ? "bg-amber-50 text-amber-700 ring-amber-600/20" :
              p.category.toUpperCase() === "AUDIT" ? "bg-emerald-50 text-emerald-700 ring-emerald-600/20" :
              "bg-gray-50 text-gray-700 ring-gray-600/20"
            )}>
              {p.category}
            </span>
          ) : (
            <span className="text-navy-300 text-xs">—</span>
          )}
          {p.projectType && (
            <span className="inline-flex items-center rounded px-1.5 py-0.5 text-[10.5px] font-medium text-navy-700 bg-navy-50 border border-navy-200/60 max-w-[145px] truncate" title={p.projectType}>
              {p.projectType}
            </span>
          )}
        </div>
      </td>

      {/* Status */}
      <td className={cell}>
        <ColorBadge colorClass={projectStatusColor(p.status)}>{formatStatus(p.status)}</ColorBadge>
      </td>

      {/* Managers */}
      <td className={cell}>
        <ManagersCell
          managers={p.managers ?? []}
          editable={canManagePMs}
          active={editing}
          onEdit={(el) => onEditManagers(p.id, el)}
        />
      </td>

      {/* Timeline */}
      <td className={cell}>
        <div className="whitespace-nowrap text-[12px] tabular-nums text-navy-500">
          {p.startDate || p.plannedEndDate ? (
            <>
              {formatISODate(p.startDate, { day: "2-digit", month: "short" })}
              <span className="mx-1 text-navy-300">→</span>
              {formatISODate(p.plannedEndDate, { day: "2-digit", month: "short", year: "2-digit" })}
            </>
          ) : (
            <span className="text-navy-300">—</span>
          )}
        </div>
        <div className="mt-1.5 flex items-center gap-2">
          <div className="h-1 flex-1 overflow-hidden rounded-full bg-navy-900/8">
            {timeline.percent !== null && (
              <div
                className={cn(
                  "h-full rounded-full",
                  timeline.tone === "late" ? "bg-danger" : timeline.tone === "soon" ? "bg-warning" : timeline.tone === "done" ? "bg-navy-300" : "bg-success"
                )}
                style={{ width: `${timeline.percent > 0 ? Math.max(3, timeline.percent) : 0}%` }}
              />
            )}
          </div>
          <span
            className={cn(
              "shrink-0 text-[11px] font-semibold",
              timeline.tone === "late" && "text-danger",
              timeline.tone === "soon" && "text-warning",
              (timeline.tone === "muted" || timeline.tone === "done") && "text-navy-300",
              timeline.tone === "normal" && "text-navy-500"
            )}
          >
            {timeline.label}
          </span>
        </div>
      </td>

      {/* Order Value */}
      <td className={cn(cell, "text-right")}>
        <span
          title={p.budgetInr ? formatCurrency(Number(p.budgetInr), p.currency) : undefined}
          className={cn("text-[13px] font-semibold tabular-nums", p.budgetInr ? "text-navy-800" : "text-navy-300")}
        >
          {p.budgetInr ? compactCurrency(p.budgetInr, p.currency) : "—"}
        </span>
      </td>

      {/* Balance */}
      <td className={cn(cell, "text-right")}>
        {p.balanceAmount !== undefined && p.balanceAmount !== null ? (
          <div>
            <span
              title={`Remaining Contract Balance: ${formatCurrency(Number(p.balanceAmount), p.currency)}${p.budgetInr && p.invoicedAmount ? ` (Order Value: ${formatCurrency(Number(p.budgetInr))} − Invoiced: ${formatCurrency(Number(p.invoicedAmount))})` : ""}`}
              className={cn(
                "text-[13px] font-semibold tabular-nums",
                Number(p.balanceAmount) < 0
                  ? "text-rose-600 font-bold"
                  : Number(p.balanceAmount) === 0
                  ? "text-navy-400"
                  : "text-emerald-700"
              )}
            >
              {compactCurrency(p.balanceAmount, p.currency)}
            </span>
            <span
              className={cn(
                "block text-[10px] font-medium",
                Number(p.balanceAmount) < 0 ? "text-rose-500 font-semibold" : "text-navy-400"
              )}
            >
              {Number(p.balanceAmount) < 0
                ? "Over-billed"
                : Number(p.balanceAmount) === 0
                ? "Fully billed"
                : "Remaining"}
            </span>
          </div>
        ) : (
          <span className="text-[13px] text-navy-300">—</span>
        )}
      </td>

      {/* Target Cost & Margin */}
      <td className={cn(cell, "text-right")}>
        {p.targetMarginPercent !== null && p.targetMarginPercent !== undefined && p.targetCostInr ? (
          <div>
            <span
              title={`Target Cost: ${formatCurrency(Number(p.targetCostInr), p.currency)}`}
              className="text-[13px] font-semibold tabular-nums text-navy-800"
            >
              {compactCurrency(p.targetCostInr, p.currency)}
            </span>
            <div className="mt-1 flex justify-end">
              <span
                className={cn(
                  "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-bold tabular-nums border shadow-2xs",
                  getMarginColorInfo(p.targetMarginPercent).badgeClass
                )}
                title={`Target Margin: ${p.targetMarginPercent}% (${getMarginColorInfo(p.targetMarginPercent).label})`}
              >
                <span className={cn("w-1.5 h-1.5 rounded-full shrink-0", getMarginColorInfo(p.targetMarginPercent).dotClass)} />
                {p.targetMarginPercent}%
              </span>
            </div>
          </div>
        ) : (
          <div>
            <span
              title="Target Cost: ₹0 (Not calculated)"
              className="text-[13px] font-semibold tabular-nums text-navy-400"
            >
              ₹0
            </span>
            <span className="block text-[10px] text-navy-400 font-medium">
              Not set
            </span>
          </div>
        )}
      </td>
    </tr>
  );
});

function ManagersCell({
  managers,
  editable,
  active,
  onEdit,
}: {
  managers: ProjectManagerRef[];
  editable: boolean;
  active: boolean;
  onEdit: (anchor: HTMLElement) => void;
}) {
  const lead = managers[0];

  const content =
    managers.length === 0 ? (
      <span className={cn(
        "inline-flex items-center gap-1.5 rounded-lg border border-dashed px-2.5 py-1.5 text-[12.5px] font-medium transition-colors",
        editable ? "border-warning/40 bg-warning-bg/40 text-warning group-hover/pm:border-warning/70 group-hover/pm:bg-warning-bg" : "border-navy-900/15 text-navy-300"
      )}>
        {editable && (
          <svg viewBox="0 0 16 16" className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
            <path d="M8 3v10M3 8h10" />
          </svg>
        )}
        {editable ? "Assign PM" : "Unassigned"}
      </span>
    ) : (
      <span className="flex min-w-0 items-center gap-2.5">
        {managers.length === 1 ? (
          <Avatar name={lead.fullName} size="sm" />
        ) : (
          <AvatarStack names={managers.map((m) => m.fullName)} max={3} size="sm" />
        )}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[12.5px] font-semibold text-navy-900">
            {lead.fullName}
            {managers.length > 1 && <span className="font-medium text-navy-400"> +{managers.length - 1}</span>}
          </span>
          <span className="block truncate text-[11px] text-navy-400">
            {managers.length > 1 ? `Lead · ${managers.length} PMs` : lead.jobLevel ? `Lead PM · ${lead.jobLevel}` : "Lead PM"}
          </span>
        </span>
        {editable && (
          <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 shrink-0 text-navy-300 opacity-0 transition-opacity duration-150 group-hover/pm:opacity-100" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M10.5 2.8 13.2 5.5 6 12.7l-3.2.5.5-3.2z" />
          </svg>
        )}
      </span>
    );

  if (!editable) return <div title={managers.map((m) => m.fullName).join(", ")}>{content}</div>;

  return (
    <button
      type="button"
      onClick={(e) => onEdit(e.currentTarget)}
      aria-haspopup="dialog"
      aria-expanded={active}
      title={managers.length ? `PMs: ${managers.map((m) => m.fullName).join(", ")} — click to change` : "Assign a project manager"}
      className={cn(
        "group/pm -mx-2 -my-1 flex w-[calc(100%+1rem)] cursor-pointer items-center rounded-lg px-2 py-1 text-left transition-colors duration-150",
        active ? "bg-navy-900/7" : "hover:bg-navy-900/5"
      )}
    >
      {content}
    </button>
  );
}

function ManagersEditor({
  project,
  onCancel,
  onSave,
}: {
  project: Project;
  onCancel: () => void;
  onSave: (project: Project, next: PickedManager[]) => void;
}) {
  const initial = useMemo<PickedManager[]>(
    () =>
      (project.managers ?? []).map((m) => ({
        key: m.key,
        fullName: m.fullName,
        jobLevel: m.jobLevel,
        employeeId: m.employeeId,
        userId: m.userId,
      })),
    [project.managers]
  );
  const [draft, setDraft] = useState<PickedManager[]>(initial);
  const changed = draft.map((d) => d.key).join("|") !== initial.map((d) => d.key).join("|");

  return (
    <div>
      <div className="border-b border-navy-900/8 px-3.5 pb-2.5 pt-3">
        <p className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-navy-400">Project managers</p>
        <p className="mt-0.5 truncate text-[13.5px] font-semibold text-navy-900">
          <span className="font-mono text-[12px] font-medium text-navy-400">{project.code}</span> · {project.name}
        </p>
      </div>
      <ManagerPickerPanel
        value={draft}
        onChange={setDraft}
        onClose={onCancel}
        footer={
          <>
            <span className="text-[11.5px] leading-snug text-navy-400">
              First is the lead. New PMs join the team at 0%.
            </span>
            <span className="flex shrink-0 gap-1.5">
              <Button size="sm" variant="ghost" onClick={onCancel}>
                Cancel
              </Button>
              <Button size="sm" disabled={!changed} onClick={() => onSave(project, draft)}>
                Save
              </Button>
            </span>
          </>
        }
      />
    </div>
  );
}
