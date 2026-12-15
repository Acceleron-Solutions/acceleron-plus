"use client";

import React, { useState, useRef, useEffect } from "react";
import type { AiScope } from "@/lib/ai-guardrails";

interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
  blocked?: boolean;
}

interface Props {
  userScope: AiScope;
  roleLabel: string;
  userName: string;
}

const SCOPE_META: Record<
  AiScope,
  { badge: string; badgeClass: string; prompts: string[] }
> = {
  admin: {
    badge: "Admin · All Projects · Read-Only",
    badgeClass: "bg-red-500/15 text-red-200 border-red-400/30",
    prompts: [
      "Give me a profit & loss summary across all projects",
      "Suggest allocation % changes to improve margin on low-margin projects",
      "Which projects are delayed and have remaining unbilled balance?",
      "Give me a project report with PO details, status, and closing dates",
      "Where do I edit an invoice or download the Projects Report?",
    ],
  },
  finance: {
    badge: "Finance · All Billing · Read-Only",
    badgeClass: "bg-teal-500/15 text-teal-200 border-teal-400/30",
    prompts: [
      "Summarize total order value, invoiced (excl. GST), and remaining balance",
      "Which projects have the highest unbilled remaining balance?",
      "List recent pending or overdue invoices",
      "Where can I edit or delete an invoice?",
    ],
  },
  pm: {
    badge: "PM · Your Projects · Read-Only",
    badgeClass: "bg-blue-500/15 text-blue-200 border-blue-400/30",
    prompts: [
      "Show P&L and remaining balance for my projects",
      "Suggest allocation % adjustments to improve profit on my projects",
      "Which of my projects are delayed or over target cost?",
      "How do I extend resource allocation for a delayed project?",
    ],
  },
  member: {
    badge: "Member · Your Projects · Read-Only",
    badgeClass: "bg-slate-500/20 text-slate-200 border-slate-400/30",
    prompts: [
      "Summarize my currently allocated projects and timelines",
      "Show my open ITSM tickets",
      "How do I submit my timesheet?",
      "Where can I view my assigned tasks?",
    ],
  },
};

/** Safe, lightweight markdown renderer using React nodes (no dangerouslySetInnerHTML). */
function renderInline(text: string): React.ReactNode[] {
  const tokens = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return tokens.map((tok, i) => {
    if (tok.startsWith("**") && tok.endsWith("**") && tok.length > 4) {
      return (
        <strong key={i} className="font-semibold text-navy-900">
          {tok.slice(2, -2)}
        </strong>
      );
    }
    if (tok.startsWith("`") && tok.endsWith("`") && tok.length > 2) {
      return (
        <code
          key={i}
          className="rounded bg-navy-900/8 px-1 py-0.5 font-mono text-[11px] text-navy-800"
        >
          {tok.slice(1, -1)}
        </code>
      );
    }
    return <React.Fragment key={i}>{tok}</React.Fragment>;
  });
}

function FormattedReply({ text }: { text: string }) {
  const lines = text.split(/\r?\n/);
  const elements: React.ReactNode[] = [];
  let listItems: React.ReactNode[] = [];

  const flushList = (keyPrefix: string) => {
    if (listItems.length > 0) {
      elements.push(
        <ul key={`${keyPrefix}-ul`} className="my-1.5 list-disc space-y-1 pl-4">
          {listItems}
        </ul>
      );
      listItems = [];
    }
  };

  lines.forEach((line, idx) => {
    const trimmed = line.trim();
    if (!trimmed) {
      flushList(`l-${idx}`);
      return;
    }
    if (/^[-*•]\s+/.test(trimmed)) {
      listItems.push(<li key={`li-${idx}`}>{renderInline(trimmed.replace(/^[-*•]\s+/, ""))}</li>);
      return;
    }
    if (/^\d+\.\s+/.test(trimmed)) {
      listItems.push(<li key={`li-${idx}`}>{renderInline(trimmed.replace(/^\d+\.\s+/, ""))}</li>);
      return;
    }
    flushList(`l-${idx}`);
    if (/^#{1,3}\s+/.test(trimmed)) {
      elements.push(
        <p key={`h-${idx}`} className="mt-2 mb-1 text-xs font-bold uppercase tracking-wide text-navy-800">
          {renderInline(trimmed.replace(/^#{1,3}\s+/, ""))}
        </p>
      );
    } else {
      elements.push(
        <p key={`p-${idx}`} className="my-1 leading-relaxed">
          {renderInline(trimmed)}
        </p>
      );
    }
  });
  flushList("end");

  return <div className="space-y-0.5 text-[13px] text-navy-800">{elements}</div>;
}

export function AiAssistantWidget({ userScope, roleLabel, userName }: Props) {
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const meta = SCOPE_META[userScope] || SCOPE_META.member;

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, loading, open]);

  const sendMessage = async (textOverride?: string) => {
    const q = (textOverride ?? input).trim();
    if (!q || loading) return;

    setError(null);
    const userMsg: Message = {
      id: `u-${Date.now()}`,
      role: "user",
      content: q,
    };

    const nextHistory = messages.slice(-8).map((m) => ({
      role: m.role,
      content: m.content,
    }));

    setMessages((prev) => [...prev, userMsg]);
    if (!textOverride) setInput("");
    setLoading(true);

    try {
      const res = await fetch("/api/ai/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: q,
          history: nextHistory,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || "Could not get a response from Acceleron AI.");
      } else {
        setMessages((prev) => [
          ...prev,
          {
            id: `a-${Date.now()}`,
            role: "assistant",
            content: data.reply || "No response received.",
            blocked: Boolean(data.blocked),
          },
        ]);
      }
    } catch {
      setError("Network error while contacting Acceleron AI.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <>
      {/* Floating Trigger Button */}
      {!open && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label="Open Acceleron AI Assistant"
          className="fixed bottom-5 right-5 z-50 flex items-center gap-2 rounded-full bg-navy-900 px-4 py-2.5 text-sm font-semibold text-white shadow-xl ring-1 ring-white/15 transition-all hover:bg-navy-800 hover:shadow-2xl cursor-pointer"
        >
          <svg className="h-4 w-4 text-sky-300" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
            <path d="M12 2l2.3 6.7L21 11l-6.7 2.3L12 20l-2.3-6.7L3 11l6.7-2.3L12 2z" />
          </svg>
          <span>Acceleron AI</span>
        </button>
      )}

      {/* Chat Drawer */}
      {open && (
        <div className="fixed bottom-5 right-5 z-50 flex h-[600px] max-h-[calc(100vh-3rem)] w-[430px] max-w-[calc(100vw-1.5rem)] flex-col overflow-hidden rounded-2xl border border-navy-900/15 bg-white shadow-2xl">
          {/* Header */}
          <div className="flex items-start justify-between gap-2 bg-navy-900 px-4 py-3 text-white">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <svg className="h-4 w-4 text-sky-300 shrink-0" viewBox="0 0 24 24" fill="currentColor">
                  <path d="M12 2l2.3 6.7L21 11l-6.7 2.3L12 20l-2.3-6.7L3 11l6.7-2.3L12 2z" />
                </svg>
                <h2 className="text-sm font-bold tracking-tight">Acceleron AI Assistant</h2>
              </div>
              <div className="mt-1 flex items-center gap-1.5 flex-wrap">
                <span
                  className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold ${meta.badgeClass}`}
                >
                  {meta.badge}
                </span>
              </div>
            </div>
            <div className="flex items-center gap-1">
              {messages.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setMessages([]);
                    setError(null);
                  }}
                  title="Clear conversation"
                  className="rounded-lg px-2 py-1 text-[11px] font-medium text-white/70 hover:bg-white/10 hover:text-white cursor-pointer"
                >
                  Clear
                </button>
              )}
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="Close AI Assistant"
                className="rounded-lg p-1 text-white/75 hover:bg-white/10 hover:text-white cursor-pointer"
              >
                <svg className="h-4 w-4" viewBox="0 0 20 20" fill="currentColor">
                  <path
                    fillRule="evenodd"
                    d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z"
                    clipRule="evenodd"
                  />
                </svg>
              </button>
            </div>
          </div>

          {/* Messages Body */}
          <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-3 space-y-3 bg-neutral-50/70">
            {messages.length === 0 ? (
              <div className="space-y-3 py-2">
                <div className="rounded-xl border border-navy-900/10 bg-white p-3.5 text-xs text-navy-600 shadow-2xs">
                  <p className="font-semibold text-navy-900">
                    Hi {userName.split(" ")[0] || "there"} ({roleLabel})
                  </p>
                  <p className="mt-1 leading-relaxed">
                    Ask me read-only questions about your authorized Acceleron Plus projects,
                    reports, P&amp;L, billing, allocation % optimization, or how to navigate the app.
                  </p>
                </div>

                <div className="space-y-1.5">
                  <p className="text-[10px] font-semibold uppercase tracking-wider text-navy-400 px-0.5">
                    Suggested Questions
                  </p>
                  {meta.prompts.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => sendMessage(prompt)}
                      className="block w-full rounded-xl border border-navy-900/10 bg-white px-3 py-2 text-left text-xs font-medium text-navy-700 transition-colors hover:border-navy-400 hover:bg-navy-50/50 cursor-pointer"
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((m) => (
                <div
                  key={m.id}
                  className={`flex ${m.role === "user" ? "justify-end" : "justify-start"}`}
                >
                  <div
                    className={`max-w-[88%] rounded-2xl px-3.5 py-2.5 shadow-2xs ${
                      m.role === "user"
                        ? "bg-navy-900 text-white text-[13px]"
                        : m.blocked
                          ? "bg-amber-50 border border-amber-200 text-amber-900 text-[13px]"
                          : "bg-white border border-navy-900/10 text-navy-800"
                    }`}
                  >
                    {m.role === "user" ? (
                      <p className="whitespace-pre-wrap leading-relaxed">{m.content}</p>
                    ) : (
                      <FormattedReply text={m.content} />
                    )}
                  </div>
                </div>
              ))
            )}

            {loading && (
              <div className="flex justify-start">
                <div className="rounded-2xl border border-navy-900/10 bg-white px-3.5 py-2.5 text-xs text-navy-500 shadow-2xs flex items-center gap-2">
                  <span className="h-2 w-2 rounded-full bg-navy-600 animate-pulse" />
                  Analyzing authorized Acceleron Plus data...
                </div>
              </div>
            )}

            {error && (
              <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 font-medium">
                {error}
              </div>
            )}
          </div>

          {/* Input Bar */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              sendMessage();
            }}
            className="border-t border-navy-900/10 bg-white p-3"
          >
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                maxLength={1500}
                placeholder="Ask about projects, P&L, allocations, or how-to..."
                disabled={loading}
                className="flex-1 rounded-xl border border-navy-900/15 bg-neutral-50 px-3 py-2 text-xs text-navy-900 placeholder:text-navy-400 focus:border-navy-600 focus:bg-white focus:outline-none"
              />
              <button
                type="submit"
                disabled={loading || !input.trim()}
                className="rounded-xl bg-navy-900 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-navy-800 disabled:opacity-40 cursor-pointer"
              >
                Send
              </button>
            </div>
            <p className="mt-1.5 text-[10px] text-navy-400 text-center">
              Read-only · RBAC enforced · No edits, secrets, or confidential salaries exposed
            </p>
          </form>
        </div>
      )}
    </>
  );
}
