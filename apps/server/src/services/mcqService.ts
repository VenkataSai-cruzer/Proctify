// ============================================================
// Proctify Server — MCQ generation orchestration
// ============================================================
// AI when a key is configured (explicit from the UI or an env var), local
// Ollama when the offline model is reachable, otherwise the deterministic
// rule-based extractor. Every failure degrades to the next layer instead of
// returning an empty question set.
// ============================================================

import { generateOnline, generateOffline, deduplicateMCQs } from "./mcqGenerator";
import { generateRuleBasedMCQs, type GeneratedMCQ } from "./mcqRules";

export type GenerationSource = "ai" | "ollama" | "rules";

export interface GenerationProgress {
  stage: "EXTRACTING" | "GENERATING" | "DEDUPLICATING" | "COMPLETE" | "ERROR";
  generated: number;
  target: number;
  currentTopic?: string;
  error?: string;
  source?: GenerationSource;
}

export interface GenerateMcqParams {
  pdfText: string;
  targetCount: number;
  mode: "online" | "offline";
  onlineProvider?: "openai" | "groq" | "gemini";
  apiKey?: string;
  offlineModel?: string;
  difficultyDistribution: { easy: number; medium: number; hard: number };
  onProgress?: (progress: GenerationProgress) => void;
}

export interface GenerationResult {
  questions: GeneratedMCQ[];
  source: GenerationSource;
  duplicatesRemoved: number;
  note?: string;
}

function envApiKey(provider: "openai" | "groq" | "gemini"): string | undefined {
  const map: Record<string, string | undefined> = {
    openai: process.env.OPENAI_API_KEY,
    groq: process.env.GROQ_API_KEY,
    gemini: process.env.GEMINI_API_KEY,
  };
  return map[provider];
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

export async function generateMcqSet(params: GenerateMcqParams): Promise<GenerationResult> {
  const targetCount = Math.max(1, Math.min(100, Math.round(params.targetCount || 10)));
  const report = (progress: GenerationProgress): void => params.onProgress?.(progress);

  report({ stage: "GENERATING", generated: 0, target: targetCount });

  let note: string | undefined;

  // ── 1. External AI (explicit key from the UI or env) ────────
  const provider = params.onlineProvider ?? "openai";
  const apiKey = params.apiKey?.trim() || envApiKey(provider);

  if (apiKey) {
    try {
      const questions = await withTimeout(
        generateOnline({
          pdfText: params.pdfText,
          targetCount,
          provider,
          apiKey,
          difficultyDistribution: params.difficultyDistribution,
        }),
        120_000,
        "AI question generation"
      );
      report({ stage: "DEDUPLICATING", generated: questions.length, target: targetCount, source: "ai" });
      const { deduped, removed } = deduplicateMCQs(questions);
      const finalQuestions = deduped.slice(0, targetCount) as GeneratedMCQ[];
      report({
        stage: "COMPLETE",
        generated: finalQuestions.length,
        target: targetCount,
        source: "ai",
      });
      return { questions: finalQuestions, source: "ai", duplicatesRemoved: removed };
    } catch (error) {
      note = `AI provider failed (${(error as Error).message}) — used offline rule-based extraction instead.`;
    }
  }

  // ── 2. Local Ollama (only when explicitly running) ──────────
  const ollamaEnabled = params.mode === "offline" && process.env.PROCTIFY_OLLAMA !== "0";
  if (ollamaEnabled) {
    try {
      const questions = await withTimeout(
        generateOffline({
          pdfText: params.pdfText,
          targetCount,
          model: params.offlineModel || "qwen3:8b",
          difficultyDistribution: params.difficultyDistribution,
        }),
        45_000,
        "Ollama question generation"
      );
      report({ stage: "DEDUPLICATING", generated: questions.length, target: targetCount, source: "ollama" });
      const { deduped, removed } = deduplicateMCQs(questions);
      const finalQuestions = deduped.slice(0, targetCount) as GeneratedMCQ[];
      report({
        stage: "COMPLETE",
        generated: finalQuestions.length,
        target: targetCount,
        source: "ollama",
      });
      return { questions: finalQuestions, source: "ollama", duplicatesRemoved: removed };
    } catch (error) {
      note =
        note ??
        `No local Ollama model answered (${(error as Error).message}) — used offline rule-based extraction instead.`;
    }
  }

  // ── 3. Deterministic offline extraction ─────────────────────
  const questions = generateRuleBasedMCQs(params.pdfText, {
    targetCount,
    dist: params.difficultyDistribution,
  });

  report({
    stage: "COMPLETE",
    generated: questions.length,
    target: targetCount,
    source: "rules",
  });

  return {
    questions,
    source: "rules",
    duplicatesRemoved: 0,
    note:
      note ??
      (apiKey
        ? undefined
        : "Generated offline from the PDF text (no AI API key configured)."),
  };
}
