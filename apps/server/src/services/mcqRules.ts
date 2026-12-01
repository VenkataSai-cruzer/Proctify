// ============================================================
// Proctify Server — Deterministic offline MCQ extraction
// ============================================================
// Used when no external AI API key is configured (and as the fallback when
// an LLM call fails). Everything here is pure, deterministic and offline: the
// same PDF text always yields the same questions, which is what makes the
// packaged .exe work on an air-gapped exam machine.
//
// Sources of questions, in priority order:
//   1. Definitional sentences   "X is/are/refers to/means Y"   → EASY
//   2. Cloze deletion of a key term in a content sentence      → MEDIUM
//   3. Numeric statements with the number removed              → HARD
// ============================================================

export type RuleDifficulty = "EASY" | "MEDIUM" | "HARD";

export interface GeneratedMCQ {
  questionText: string;
  options: { index: number; text: string }[];
  correctIndex: number;
  difficulty: RuleDifficulty;
  topicTag: string;
}

export interface RuleGenOptions {
  targetCount: number;
  dist: { easy: number; medium: number; hard: number };
  seed?: number;
}

const STOPWORDS = new Set([
  "the", "and", "for", "are", "but", "not", "you", "all", "any", "can", "had",
  "her", "was", "one", "our", "out", "day", "get", "has", "him", "his", "how",
  "its", "may", "new", "now", "old", "see", "two", "way", "who", "boy", "did",
  "she", "use", "that", "with", "have", "this", "will", "your", "from", "they",
  "know", "want", "been", "good", "much", "some", "time", "very", "when", "come",
  "here", "just", "like", "long", "make", "many", "more", "only", "over", "such",
  "take", "than", "them", "well", "were", "what", "also", "into", "most", "must",
  "each", "other", "which", "their", "there", "these", "those", "about", "would",
  "could", "should", "being", "between", "through", "where", "while", "because",
  "following", "according", "statement", "source", "text", "material", "above",
  "below", "therefore", "however", "further", "within", "without", "under",
]);

const FILLER_OPTIONS = [
  "It is not described anywhere in the source material",
  "It applies only outside the scope of this text",
  "It is the exact opposite of the stated definition",
  "It is unrelated to the topic under discussion",
];

// ── Deterministic helpers ─────────────────────────────────────

function hashString(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededShuffle<T>(items: T[], seed: number): T[] {
  const out = [...items];
  const random = mulberry32(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    const a = out[i]!;
    out[i] = out[j]!;
    out[j] = a;
  }
  return out;
}

// ── Text preparation ──────────────────────────────────────────

function splitSentences(text: string): string[] {
  return text
    .replace(/\r/g, "\n")
    .split(/(?<=[.!?])\s+|\n+/)
    .map((line) =>
      line
        .replace(/^[\s•*\-–—]+/, "")
        .replace(/\s+/g, " ")
        .trim()
    )
    .filter((line) => line.length >= 35 && line.length <= 340)
    .filter((line) => (line.match(/[A-Za-z]/g) ?? []).length >= 20);
}

function words(sentence: string): string[] {
  return sentence.split(/\s+/).filter(Boolean);
}

function keyTerm(sentence: string): string | null {
  let best: string | null = null;
  for (const raw of words(sentence)) {
    const clean = raw.replace(/^[^\w]+|[^\w]+$/g, "");
    if (clean.length < 5 || clean.length > 24) continue;
    if (!/^[A-Za-z][A-Za-z-]*$/.test(clean)) continue;
    if (STOPWORDS.has(clean.toLowerCase())) continue;
    if (!best || clean.length > best.length) best = clean;
  }
  return best;
}

function topicTag(sentence: string): string {
  const term = keyTerm(sentence);
  if (!term) return "General";
  return term.charAt(0).toUpperCase() + term.slice(1).toLowerCase();
}

function trimSentence(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim().replace(/[.;:,]$/, "");
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).trim()}…`;
}

function isTrivialTerm(term: string): boolean {
  const lower = term.trim().toLowerCase();
  if (lower.length < 3) return true;
  if (/^(it|this|that|there|they|these|those|he|she|we|you|i|one|some|many)$/.test(lower)) {
    return true;
  }
  return words(lower).length > 9;
}

// ── Candidate construction ────────────────────────────────────

type CandidateKind = "definition" | "cloze" | "numeric";

interface Candidate {
  kind: CandidateKind;
  questionText: string;
  correctText: string;
  pool: string[];
}

const DEFINITION_PATTERNS: RegExp[] = [
  /^(.{3,80}?)\s+(?:is|are)\s+(?:defined as|known as|called|referred to as)\s+(.{12,})$/i,
  /^(.{3,80}?)\s+(?:refers to|means|denotes|describes)\s+(.{12,})$/i,
  /^(.{3,80}?)\s+(?:is|are)\s+(.{18,})$/i,
];

function definitionFacts(sentences: string[]): { term: string; definition: string; sentence: string }[] {
  const facts: { term: string; definition: string; sentence: string }[] = [];
  for (const sentence of sentences) {
    for (const pattern of DEFINITION_PATTERNS) {
      const match = pattern.exec(sentence);
      if (!match) continue;
      const term = (match[1] ?? "").replace(/[.;:,]$/, "").trim();
      const definition = (match[2] ?? "").replace(/[.;:,]$/, "").trim();
      if (isTrivialTerm(term) || definition.length < 12) continue;
      facts.push({ term, definition, sentence });
      break;
    }
  }
  return facts;
}

function numericCandidates(sentences: string[]): Candidate[] {
  const out: Candidate[] = [];
  const numbers: string[] = [];

  for (const sentence of sentences) {
    const match = /\b\d+(?:[.,]\d+)?\s?(?:%|kg|g|mg|km|cm|mm|m|s|min|minutes?|hours?|days?|years?|K|°C|°F)?\b/.exec(
      sentence
    );
    if (!match) continue;
    numbers.push(match[0].trim());
  }

  for (const sentence of sentences) {
    const match = /\b\d+(?:[.,]\d+)?\s?(?:%|kg|g|mg|km|cm|mm|m|s|min|minutes?|hours?|days?|years?|K|°C|°F)?\b/.exec(
      sentence
    );
    if (!match) continue;

    const value = match[0].trim();
    const blanked = sentence.replace(match[0], "________");
    if (!blanked.includes("________")) continue;

    const numeric = Number(value.replace(/[^\d.]/g, ""));
    const distractors = numbers.filter((n) => n !== value);
    if (Number.isFinite(numeric) && numeric > 0) {
      distractors.push(String(Math.round(numeric * 2)));
      distractors.push(String(Math.max(1, Math.round(numeric / 2))));
      distractors.push(String(Math.round(numeric + 10)));
    }

    out.push({
      kind: "numeric",
      questionText: `According to the source text, which value completes this statement? "${trimSentence(
        blanked,
        190
      )}"`,
      correctText: value,
      pool: distractors,
    });
  }

  return out;
}

function clozeCandidates(sentences: string[]): Candidate[] {
  const terms = new Set<string>();
  for (const sentence of sentences) {
    const term = keyTerm(sentence);
    if (term) terms.add(term);
  }
  const termPool = [...terms];

  const out: Candidate[] = [];
  for (const sentence of sentences) {
    const term = keyTerm(sentence);
    if (!term) continue;
    const blanked = sentence.replace(new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`), "________");
    if (!blanked.includes("________")) continue;
    out.push({
      kind: "cloze",
      questionText: `Complete the statement: "${trimSentence(blanked, 190)}"`,
      correctText: term,
      pool: termPool.filter((t) => t.toLowerCase() !== term.toLowerCase()),
    });
  }
  return out;
}

function definitionCandidates(
  facts: { term: string; definition: string; sentence: string }[]
): Candidate[] {
  const definitions = facts.map((fact) => fact.definition);

  return facts.map((fact) => ({
    kind: "definition" as const,
    questionText: `Which of the following best describes "${trimSentence(fact.term, 60)}"?`,
    correctText: trimSentence(fact.definition, 165),
    pool: definitions
      .filter((definition) => definition !== fact.definition)
      .map((definition) => trimSentence(definition, 165)),
  }));
}

// ── Option assembly ───────────────────────────────────────────

function buildOptions(
  correctText: string,
  pool: string[],
  seed: number
): { options: { index: number; text: string }[]; correctIndex: number } {
  const seen = new Set([correctText.trim().toLowerCase()]);
  const distractors: string[] = [];

  for (const raw of pool) {
    const text = trimSentence(raw, 165);
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    distractors.push(text);
    if (distractors.length === 3) break;
  }

  for (const filler of FILLER_OPTIONS) {
    if (distractors.length === 3) break;
    const key = filler.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    distractors.push(filler);
  }

  const shuffled = seededShuffle([correctText, ...distractors], seed);
  const correctIndex = Math.max(0, shuffled.indexOf(correctText));

  return {
    options: shuffled.map((text, index) => ({ index, text })),
    correctIndex,
  };
}

// ── Public API ────────────────────────────────────────────────

export function generateRuleBasedMCQs(text: string, options: RuleGenOptions): GeneratedMCQ[] {
  const targetCount = Math.max(1, Math.min(100, Math.round(options.targetCount || 10)));
  const sentences = splitSentences(text);

  if (sentences.length === 0) {
    throw new Error(
      "The extracted text is too short or fragmented to build questions. " +
        "Upload a PDF with descriptive paragraphs (not a slide deck of images)."
    );
  }

  const facts = definitionFacts(sentences);
  const definitions = definitionCandidates(facts);
  const clozes = clozeCandidates(sentences);
  const numerics = numericCandidates(sentences);

  const totalWeight = Math.max(1, options.dist.easy + options.dist.medium + options.dist.hard);
  const wanted = {
    EASY: Math.round((targetCount * options.dist.easy) / totalWeight),
    MEDIUM: Math.round((targetCount * options.dist.medium) / totalWeight),
    HARD: Math.round((targetCount * options.dist.hard) / totalWeight),
  };

  const chosen: { candidate: Candidate; difficulty: RuleDifficulty }[] = [];
  const usedStems = new Set<string>();

  const take = (pool: Candidate[], difficulty: RuleDifficulty, count: number): void => {
    for (const candidate of pool) {
      if (chosen.filter((c) => c.difficulty === difficulty).length >= count) return;
      const key = candidate.questionText.toLowerCase();
      if (usedStems.has(key)) continue;
      usedStems.add(key);
      chosen.push({ candidate, difficulty });
    }
  };

  take(definitions, "EASY", wanted.EASY);
  take(clozes, "MEDIUM", wanted.MEDIUM);
  take(numerics, "HARD", wanted.HARD);

  // Top up from any remaining candidate, preferring the most under-filled tier.
  const remaining: Candidate[] = [...definitions, ...clozes, ...numerics];
  for (const candidate of remaining) {
    if (chosen.length >= targetCount) break;
    const key = candidate.questionText.toLowerCase();
    if (usedStems.has(key)) continue;
    usedStems.add(key);

    const shortfall: Record<RuleDifficulty, number> = {
      EASY: wanted.EASY - chosen.filter((c) => c.difficulty === "EASY").length,
      MEDIUM: wanted.MEDIUM - chosen.filter((c) => c.difficulty === "MEDIUM").length,
      HARD: wanted.HARD - chosen.filter((c) => c.difficulty === "HARD").length,
    };
    const difficulty =
      candidate.kind === "definition"
        ? "EASY"
        : candidate.kind === "numeric"
          ? "HARD"
          : shortfall.EASY > shortfall.MEDIUM ? "EASY" : "MEDIUM";

    chosen.push({ candidate, difficulty });
  }

  if (chosen.length === 0) {
    throw new Error(
      "No question patterns could be derived from this PDF. Try a text-heavy " +
        "document, or configure an AI provider for generation."
    );
  }

  return chosen.slice(0, targetCount).map(({ candidate, difficulty }, index) => {
    const { options: built, correctIndex } = buildOptions(
      candidate.correctText,
      candidate.pool,
      hashString(`${candidate.questionText}|${index}|${options.seed ?? 7}`)
    );

    return {
      questionText: trimSentence(candidate.questionText, 500),
      options: built,
      correctIndex,
      difficulty,
      topicTag: topicTag(sentences[index % sentences.length] ?? candidate.questionText),
    };
  });
}
