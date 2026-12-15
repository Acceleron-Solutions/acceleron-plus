import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import {
  MAX_HISTORY_TURNS,
  MAX_MESSAGE_CHARS,
  buildAiSystemPrompt,
  checkAiRateLimit,
  evaluateInputGuardrails,
  sanitizeAiOutput,
} from "@/lib/ai-guardrails";
import { buildRbacedAiContext, resolveAiScope } from "@/lib/ai-context";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Authentication required." }, { status: 401 });
    }

    const rate = checkAiRateLimit(session.userId);
    if (!rate.allowed) {
      return NextResponse.json(
        {
          error: `Rate limit reached. Please wait ${rate.retryAfterSec ?? 60} seconds before asking another question.`,
        },
        { status: 429 }
      );
    }

    let body: { message?: unknown; history?: unknown };
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
    }

    const message = typeof body.message === "string" ? body.message.trim() : "";
    const resolvedQuick = await resolveAiScope(session);

    // 1. Pre-LLM deterministic security guardrails
    const guard = evaluateInputGuardrails(message);
    if (!guard.allowed) {
      return NextResponse.json({
        reply: guard.refusal,
        blocked: true,
        scope: resolvedQuick.scope,
        roleLabel: resolvedQuick.roleLabel,
      });
    }

    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      return NextResponse.json(
        { error: "Acceleron AI is not configured on this server (missing GEMINI_API_KEY)." },
        { status: 503 }
      );
    }

    // 2. Load strictly read-only, RBAC-scoped database context
    const { resolved, contextJson } = await buildRbacedAiContext(session, message);

    const systemPrompt = buildAiSystemPrompt({
      scope: resolved.scope,
      userName: session.fullName || session.email,
      roleLabel: resolved.roleLabel,
      contextJson,
    });

    // 3. Sanitize & bound prior conversation turns
    const rawHistory = Array.isArray(body.history) ? body.history : [];
    const safeHistory: ChatTurn[] = rawHistory
      .filter(
        (t): t is ChatTurn =>
          Boolean(t) &&
          typeof t === "object" &&
          ((t as ChatTurn).role === "user" || (t as ChatTurn).role === "assistant") &&
          typeof (t as ChatTurn).content === "string"
      )
      .slice(-MAX_HISTORY_TURNS)
      .map((t) => ({
        role: t.role,
        content: t.content.slice(0, MAX_MESSAGE_CHARS),
      }));

    const contents = [
      ...safeHistory.map((turn) => ({
        role: turn.role === "assistant" ? "model" : "user",
        parts: [{ text: turn.content }],
      })),
      {
        role: "user",
        parts: [{ text: message }],
      },
    ];

    const configuredModel = process.env.GEMINI_MODEL?.trim() || "gemini-3.5-flash-lite";
    const candidateModels = [
      configuredModel,
      ...(configuredModel !== "gemini-3.5-flash-lite" ? ["gemini-3.5-flash-lite"] : []),
    ];

    const requestBody = JSON.stringify({
      system_instruction: {
        parts: [{ text: systemPrompt }],
      },
      contents,
      generationConfig: {
        temperature: 0.2,
        topP: 0.9,
        maxOutputTokens: 2048,
      },
      safetySettings: [
        { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
        { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
        { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
        { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
      ],
    });

    let geminiRes: Response | null = null;
    for (const model of candidateModels) {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent`;
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: requestBody,
      });
      geminiRes = res;
      if (res.ok) break;
      if (res.status !== 404) break;
    }

    if (!geminiRes || !geminiRes.ok) {
      const errText = geminiRes ? await geminiRes.text().catch(() => "") : "No response";
      console.error("[ai.chat] Gemini API error:", geminiRes?.status, errText.slice(0, 400));
      return NextResponse.json(
        { error: "Acceleron AI is temporarily unavailable. Please try again in a moment." },
        { status: 502 }
      );
    }

    const geminiJson = (await geminiRes.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string }> };
      }>;
    };

    const rawReply =
      geminiJson.candidates?.[0]?.content?.parts
        ?.map((p) => p.text ?? "")
        .join("")
        .trim() ||
      "I could not generate a response for that question. Please rephrase your Acceleron Plus query.";

    // 4. Post-LLM output sanitization (defense-in-depth)
    const reply = sanitizeAiOutput(rawReply);

    return NextResponse.json({
      reply,
      blocked: false,
      scope: resolved.scope,
      roleLabel: resolved.roleLabel,
    });
  } catch (err) {
    console.error("[ai.chat] Unexpected error:", err);
    return NextResponse.json(
      { error: "Failed to process AI request." },
      { status: 500 }
    );
  }
}
