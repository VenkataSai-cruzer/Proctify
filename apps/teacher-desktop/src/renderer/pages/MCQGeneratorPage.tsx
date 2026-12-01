// ============================================================
// Proctify Teacher — MCQ Generator Page
// PDF upload → extraction → generation (AI or offline rules) → exam bank
// ============================================================
// Generation is a single REST round trip (POST /api/mcq/:id/generate-from-pdf)
// so it works identically in dev and inside the packaged .exe: the server
// extracts the text, generates the questions, saves them and reports the
// source it used (AI / local model / offline rules).
// ============================================================

import { useEffect, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { AppShell } from "../components/layout/AppShell";
import { Card, CardHeader } from "../components/ui/Card";
import { Button } from "../components/ui/Button";
import { Badge } from "../components/ui/Badge";
import { useExamStore } from "../store/examStore";
import { api } from "../lib/api";
import { cn, difficultyBg } from "../lib/utils";
import toast from "react-hot-toast";
import type { MCQQuestion } from "@secureassess/shared";

type Mode = "online" | "offline";
type Provider = "openai" | "groq" | "gemini";

interface ExtractionResult {
  text: string;
  pages: number;
  wordCount: number;
  method: string;
}

interface GenerationResponse {
  imported: number;
  totalQuestions: number;
  source: "ai" | "ollama" | "rules";
  note?: string;
  pages: number;
  wordCount: number;
  extractionMethod: string;
  questions: Array<Omit<MCQQuestion, "id" | "examId" | "points" | "orderIndex">>;
}

const pointsFor = (difficulty: MCQQuestion["difficulty"]): number =>
  difficulty === "EASY" ? 10 : difficulty === "MEDIUM" ? 20 : 30;

const sourceLabel = (source: GenerationResponse["source"]): string =>
  source === "ai" ? "AI provider" : source === "ollama" ? "local Ollama model" : "offline rule-based extraction";

export default function MCQGeneratorPage() {
  const { id = "" } = useParams();
  const generatedQs = useExamStore((s) => s.generatedQuestions);
  const genProgress = useExamStore((s) => s.mcqGenProgress);
  const setProgress = useExamStore((s) => s.setMcqGenProgress);
  const setGeneratedQuestions = useExamStore((s) => s.setGeneratedQuestions);
  const clearQs = useExamStore((s) => s.clearGeneratedQuestions);

  // Existing questions
  const [existingQs, setExistingQs] = useState<MCQQuestion[]>([]);
  const [loadedExisting, setLoadedExisting] = useState(false);

  // PDF
  const [pdfFile, setPdfFile] = useState<File | null>(null);
  const [pdfText, setPdfText] = useState("");
  const [extraction, setExtraction] = useState<ExtractionResult | null>(null);
  const [pdfError, setPdfError] = useState("");
  const [extracting, setExtracting] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  // Gen config
  const [mode, setMode] = useState<Mode>("offline");
  const [provider, setProvider] = useState<Provider>("groq");
  const [apiKey, setApiKey] = useState("");
  const [offlineModel, setOfflineModel] = useState("qwen3:8b");
  const [targetCount, setTargetCount] = useState(30);
  const [dist, setDist] = useState({ easy: 40, medium: 40, hard: 20 });
  const [generating, setGenerating] = useState(false);
  const [lastSource, setLastSource] = useState<GenerationResponse["source"] | null>(null);
  const [lastNote, setLastNote] = useState<string | null>(null);

  useEffect(() => {
    setPdfFile(null);
    setPdfText("");
    setExtraction(null);
    setPdfError("");
    clearQs();
  }, [id, clearQs]);

  const loadExisting = async () => {
    try {
      const { questions } = await api.get<{ questions: MCQQuestion[] }>(`/api/mcq/${id}`);
      setExistingQs(questions);
      setLoadedExisting(true);
    } catch (err) {
      toast.error((err as Error).message ?? "Failed to load questions");
    }
  };

  const handlePdfUpload = async (file: File) => {
    if (!file) return;
    setPdfFile(file);
    setPdfText("");
    setExtraction(null);
    setPdfError("");
    setExtracting(true);

    try {
      const form = new FormData();
      form.append("pdf", file);
      const result = await api.upload<ExtractionResult>(`/api/mcq/${id}/extract-pdf`, form);
      setPdfText(result.text);
      setExtraction(result);
      toast.success(
        `Extracted ${result.wordCount.toLocaleString()} words from ${result.pages} page(s)`
      );
    } catch (err) {
      const message = (err as Error).message ?? "PDF extraction failed";
      setPdfError(message);
      toast.error(message, { duration: 7000 });
    } finally {
      setExtracting(false);
    }
  };

  const handleGenerate = async () => {
    if (!pdfFile) { toast.error("Choose a PDF first"); return; }
    if (dist.easy + dist.medium + dist.hard !== 100) {
      toast.error("Difficulty distribution must sum to 100%");
      return;
    }

    setGenerating(true);
    setLastSource(null);
    setLastNote(null);
    clearQs();
    setProgress({ examId: id, stage: "GENERATING", generated: 0, target: targetCount });

    const form = new FormData();
    form.append("pdf", pdfFile);
    form.append("targetCount", String(targetCount));
    form.append("distribution", JSON.stringify(dist));
    form.append("mode", mode);
    if (mode === "online") {
      form.append("provider", provider);
      if (apiKey.trim()) form.append("apiKey", apiKey.trim());
    } else {
      form.append("offlineModel", offlineModel);
    }

    try {
      const result = await api.upload<GenerationResponse>(
        `/api/mcq/${id}/generate-from-pdf`,
        form
      );

      const mapped: MCQQuestion[] = result.questions.map((question, index) => ({
        ...question,
        id: `generated-${index}`,
        examId: id,
        points: pointsFor(question.difficulty),
        orderIndex: index,
      }));

      setGeneratedQuestions(mapped);
      setLastSource(result.source);
      setLastNote(result.note ?? null);
      setProgress({
        examId: id,
        stage: "COMPLETE",
        generated: result.imported,
        target: targetCount,
      });

      toast.success(
        `Generated ${result.imported} questions (${sourceLabel(result.source)}) — saved to the exam bank`
      );
      await loadExisting();
    } catch (err) {
      const message = (err as Error).message ?? "Generation failed";
      setProgress({ examId: id, stage: "ERROR", generated: 0, target: targetCount, error: message });
      toast.error(message, { duration: 8000 });
    } finally {
      setGenerating(false);
    }
  };

  const handleDeleteQuestion = async (qId: string) => {
    await api.delete(`/api/mcq/${id}/${qId}`);
    setExistingQs((qs) => qs.filter((q) => q.id !== qId));
    toast.success("Question deleted");
  };

  return (
    <AppShell title="MCQ Generator" subtitle="PDF → structured questions (AI or offline rules)">
      <div className="p-5 grid grid-cols-5 gap-5 h-[calc(100vh-7rem)] overflow-hidden">

        {/* Left panel: config */}
        <div className="col-span-2 flex flex-col gap-4 overflow-y-auto">
          {/* PDF Upload */}
          <Card>
            <CardHeader title="1. Source PDF" />
            <div className="p-4 space-y-3">
              <div
                onClick={() => fileRef.current?.click()}
                className="border-2 border-dashed border-[#374151] rounded-xl p-6 text-center cursor-pointer hover:border-cobalt-500/50 transition-colors"
              >
                <p className="text-sm text-slate-400">
                  {pdfFile ? pdfFile.name : "Drop PDF here or click to browse"}
                </p>
                <p className="text-xs text-slate-600 mt-1">Max 50 MB · text-based PDF</p>
              </div>
              <input ref={fileRef} type="file" accept=".pdf" className="hidden"
                onChange={(e) => e.target.files?.[0] && handlePdfUpload(e.target.files[0])} />
              {extracting && <p className="text-xs text-cobalt-400 animate-pulse">Extracting text…</p>}
              {pdfError && (
                <div className="bg-red-500/10 border border-red-500/30 rounded-lg p-2.5">
                  <p className="text-[11px] text-red-300 leading-relaxed">{pdfError}</p>
                </div>
              )}
              {extraction && (
                <p className="text-[10px] text-emerald-400">
                  {extraction.wordCount.toLocaleString()} words · {extraction.pages} page(s) ·{" "}
                  {extraction.method === "pdf-parse" ? "pdf-parse" : "built-in extractor"}
                </p>
              )}
              {pdfText && (
                <div className="bg-[#0B1120] rounded-lg p-2.5 max-h-28 overflow-y-auto">
                  <p className="text-[10px] text-slate-500 font-mono leading-relaxed">
                    {pdfText.slice(0, 400)}…
                  </p>
                </div>
              )}
            </div>
          </Card>

          {/* Mode & Config */}
          <Card>
            <CardHeader title="2. Generation Mode" />
            <div className="p-4 space-y-4">
              <div className="flex gap-2">
                {(["online", "offline"] as Mode[]).map((m) => (
                  <button key={m} onClick={() => setMode(m)}
                    className={cn("flex-1 py-2 rounded-lg text-xs font-semibold capitalize transition-all",
                      mode === m ? "bg-cobalt-500 text-white" : "bg-[#1F2937] text-slate-400 hover:text-white")}>
                    {m === "online" ? "☁ Online LLM" : "⚡ Offline (Ollama / rules)"}
                  </button>
                ))}
              </div>

              {mode === "online" ? (
                <div className="space-y-3">
                  <div>
                    <label className="text-xs text-slate-400 mb-1 block">Provider</label>
                    <select value={provider} onChange={(e) => setProvider(e.target.value as Provider)}
                      className="w-full bg-[#0B1120] border border-[#374151] text-sm text-white rounded-lg px-3 py-2 focus:outline-none focus:ring-1 focus:ring-cobalt-500">
                      <option value="groq">Groq (llama-3.1-8b-instant)</option>
                      <option value="openai">OpenAI (gpt-4o-mini)</option>
                      <option value="gemini">Gemini (gemini-1.5-flash)</option>
                    </select>
                  </div>
                  <div>
                    <label className="text-xs text-slate-400 mb-1 block">API Key</label>
                    <input type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)}
                      className="w-full bg-[#0B1120] border border-[#374151] text-sm text-white rounded-lg px-3 py-2 font-mono focus:outline-none focus:ring-1 focus:ring-cobalt-500"
                      placeholder="sk-… (optional — env keys are used if empty)" />
                  </div>
                </div>
              ) : (
                <div>
                  <label className="text-xs text-slate-400 mb-1 block">Local model (optional)</label>
                  <input value={offlineModel} onChange={(e) => setOfflineModel(e.target.value)}
                    className="w-full bg-[#0B1120] border border-[#374151] text-sm text-white rounded-lg px-3 py-2 font-mono focus:outline-none focus:ring-1 focus:ring-cobalt-500"
                    placeholder="qwen3:8b" />
                  <p className="text-[10px] text-slate-600 mt-1">
                    If Ollama is not running, questions are extracted deterministically from the
                    PDF text — no internet or model required.
                  </p>
                </div>
              )}

              <div>
                <label className="text-xs text-slate-400 mb-1 block">Target Count: {targetCount}</label>
                <input type="range" min={5} max={100} value={targetCount} onChange={(e) => setTargetCount(Number(e.target.value))}
                  className="w-full accent-cobalt-500" />
              </div>

              <div className="space-y-1.5">
                <label className="text-xs text-slate-400 block">Difficulty Distribution</label>
                {(["easy", "medium", "hard"] as const).map((d) => (
                  <div key={d} className="flex items-center gap-2">
                    <span className={cn("text-[10px] font-semibold w-12 capitalize", d === "easy" ? "text-emerald-400" : d === "medium" ? "text-amber-400" : "text-red-400")}>{d}</span>
                    <input type="range" min={0} max={100} value={dist[d]}
                      onChange={(e) => setDist((dd) => ({ ...dd, [d]: Number(e.target.value) }))}
                      className="flex-1 accent-cobalt-500" />
                    <span className="text-xs text-slate-400 tabular-nums w-8 text-right">{dist[d]}%</span>
                  </div>
                ))}
                <p className={cn("text-[10px]", dist.easy + dist.medium + dist.hard !== 100 ? "text-red-400" : "text-slate-600")}>
                  Total: {dist.easy + dist.medium + dist.hard}%
                </p>
              </div>

              <Button className="w-full" onClick={handleGenerate} loading={generating} disabled={!pdfFile}>
                {generating ? "Generating…" : "Generate & Save Questions"}
              </Button>

              {genProgress && generating && (
                <div className="bg-[#0B1120] rounded-lg p-3 space-y-1.5">
                  <div className="flex justify-between text-xs">
                    <span className="text-slate-400">{genProgress.stage}</span>
                    <span className="tabular-nums text-cobalt-400">{genProgress.generated}/{genProgress.target}</span>
                  </div>
                  <div className="h-1.5 bg-[#1F2937] rounded-full overflow-hidden">
                    <div className="h-full bg-cobalt-500 rounded-full transition-all duration-500"
                      style={{ width: `${Math.min(100, (genProgress.generated / Math.max(1, genProgress.target)) * 100)}%` }} />
                  </div>
                  {genProgress.error && <p className="text-[10px] text-red-400">{genProgress.error}</p>}
                </div>
              )}

              {lastSource && !generating && (
                <div className="bg-emerald-500/10 border border-emerald-500/30 rounded-lg p-2.5 space-y-1">
                  <p className="text-[11px] text-emerald-300">
                    Source: {sourceLabel(lastSource)} · saved to the exam bank
                  </p>
                  {lastNote && <p className="text-[10px] text-slate-400 leading-relaxed">{lastNote}</p>}
                </div>
              )}
            </div>
          </Card>
        </div>

        {/* Right panel: generated + existing questions */}
        <div className="col-span-3 flex flex-col gap-4 overflow-y-auto">
          {generatedQs.length > 0 && (
            <Card>
              <CardHeader
                title={`Newly Generated (${generatedQs.length})`}
                subtitle={lastSource ? sourceLabel(lastSource) : ""}
              />
              <div className="max-h-72 overflow-y-auto divide-y divide-[#1F2937]">
                {generatedQs.map((q, i) => (
                  <div key={`gen-${i}`} className="px-4 py-3">
                    <div className="flex items-start justify-between gap-2">
                      <p className="text-sm text-white leading-snug flex-1">{q.questionText}</p>
                      <Badge className={cn("text-[9px] flex-shrink-0", difficultyBg(q.difficulty))}>
                        {q.difficulty}
                      </Badge>
                    </div>
                    <div className="grid grid-cols-2 gap-1 mt-2">
                      {q.options.map((o) => (
                        <p key={o.index} className={cn(
                          "text-xs rounded px-2 py-1",
                          o.index === q.correctIndex ? "bg-emerald-500/15 text-emerald-400" : "text-slate-500"
                        )}>
                          {String.fromCharCode(65 + o.index)}. {o.text}
                        </p>
                      ))}
                    </div>
                    {q.topicTag && <p className="text-[10px] text-slate-600 mt-1 italic">{q.topicTag}</p>}
                  </div>
                ))}
              </div>
            </Card>
          )}

          <Card>
            <CardHeader
              title="Exam Questions"
              subtitle={loadedExisting ? `${existingQs.length} questions in the bank` : ""}
              actions={
                <Button size="xs" variant="secondary" onClick={loadExisting}>Refresh</Button>
              }
            />
            {!loadedExisting ? (
              <div className="p-6 text-center">
                <Button variant="ghost" size="sm" onClick={loadExisting}>Load Questions</Button>
              </div>
            ) : existingQs.length === 0 ? (
              <p className="text-xs text-slate-500 text-center p-6">No questions yet. Generate from a PDF above.</p>
            ) : (
              <div className="divide-y divide-[#1F2937] max-h-96 overflow-y-auto">
                {existingQs.map((q, i) => (
                  <div key={q.id} className="px-4 py-3 group">
                    <div className="flex items-start gap-2">
                      <span className="text-xs text-slate-600 tabular-nums w-5 flex-shrink-0 pt-0.5">{i + 1}.</span>
                      <div className="flex-1 min-w-0">
                        <p className="text-sm text-white leading-snug">{q.questionText}</p>
                        <div className="flex items-center gap-2 mt-1">
                          <Badge className={cn("text-[9px]", difficultyBg(q.difficulty))}>{q.difficulty}</Badge>
                          <span className="text-[10px] text-slate-500">{q.points} pts</span>
                          {q.topicTag && <span className="text-[10px] text-slate-600 italic">{q.topicTag}</span>}
                        </div>
                      </div>
                      <button onClick={() => handleDeleteQuestion(q.id)}
                        className="opacity-0 group-hover:opacity-100 transition-opacity text-red-500 hover:text-red-400 p-1 text-xs">✕</button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Card>
        </div>
      </div>
    </AppShell>
  );
}
