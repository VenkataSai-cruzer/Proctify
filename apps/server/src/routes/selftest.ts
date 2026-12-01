// ============================================================
// Proctify Server — End-to-end self test (GET /api/test/selftest)
// ============================================================
// Only mounted when PROCTIFY_SELFTEST=1 (set by the packaged smoke test), so
// it can never be reached on a teacher's live server. It proves the three
// flows that used to be broken inside the packaged bundle:
//   1. PDF → text extraction (built-in extractor, no fixture files)
//   2. Text → structured MCQs (deterministic offline engine)
//   3. Deferred grading → reconciled score + violation deduction
// plus SQLite WAL mode.
// ============================================================

import { Router } from "express";
import crypto from "crypto";
import { prisma } from "../utils/prismaClient";
import { logger } from "../utils/logger";
import { extractPdfText, buildTestPdf } from "../services/pdfExtract";
import { generateRuleBasedMCQs } from "../services/mcqRules";
import { reconcileSession } from "../services/gradingService";
import { MCQQuestionSchema } from "@secureassess/shared";

export const selftestRouter = Router();

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

const SAMPLE_LINES = [
  "Photosynthesis is the process by which green plants convert light energy into chemical energy.",
  "Chlorophyll is the green pigment that absorbs light in the chloroplast of a plant cell.",
  "Cellular respiration refers to the breakdown of glucose to release usable energy in cells.",
  "The mitochondria is the organelle responsible for producing most of the cell's ATP supply.",
  "Osmosis means the movement of water molecules across a semi-permeable membrane.",
  "A typical eukaryotic cell contains 46 chromosomes in humans and divides every 24 hours.",
];

function sampleText(): string {
  return SAMPLE_LINES.join(" ");
}

async function checkPdfExtraction(): Promise<Check> {
  const pdf = buildTestPdf(SAMPLE_LINES);
  const extraction = await extractPdfText(pdf);
  const ok =
    extraction.text.includes("Photosynthesis") &&
    extraction.text.includes("mitochondria") &&
    extraction.wordCount >= 30;
  return {
    name: "pdf-extraction",
    ok,
    detail: `${extraction.method}: ${extraction.pages} page(s), ${extraction.wordCount} words, ${extraction.text.length} chars`,
  };
}

function checkMcqGeneration(): Check {
  const questions = generateRuleBasedMCQs(sampleText(), {
    targetCount: 8,
    dist: { easy: 40, medium: 40, hard: 20 },
  });

  const failures: string[] = [];
  for (const question of questions) {
    const parsed = MCQQuestionSchema.safeParse(question);
    if (!parsed.success) failures.push(parsed.error.issues.map((i) => i.message).join(", "));
  }

  const uniqueOptions = questions.every(
    (question) => new Set(question.options.map((o) => o.text)).size === 4
  );

  return {
    name: "mcq-generation",
    ok: questions.length >= 5 && failures.length === 0 && uniqueOptions,
    detail: `${questions.length} questions, difficulties=${questions
      .map((q) => q.difficulty)
      .join("/")}, schemaErrors=${failures.length}, uniqueOptions=${uniqueOptions}`,
  };
}

async function checkDeferredGrading(): Promise<Check> {
  const suffix = crypto.randomBytes(4).toString("hex");
  const ids = {
    teacher: crypto.randomUUID(),
    exam: crypto.randomUUID(),
    machine: `SYS-${Math.floor(100 + Math.random() * 800)}`,
    roster: crypto.randomUUID(),
    session: crypto.randomUUID(),
    questionIds: [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()],
    violation: crypto.randomUUID(),
  };
  const mac = `02:${suffix.slice(0, 2)}:${suffix.slice(2, 4)}:${suffix.slice(4, 6)}:${suffix.slice(6, 8)}:99`;

  try {
    await prisma.teacher.create({
      data: {
        id: ids.teacher,
        email: `selftest-${suffix}@proctify.local`,
        passwordHash: "not-a-real-hash",
        name: "Self Test Teacher",
      },
    });

    await prisma.exam.create({
      data: {
        id: ids.exam,
        title: "Self Test Exam",
        subject: "Biology",
        durationMinutes: 30,
        status: "COMPLETED",
        teacherId: ids.teacher,
      },
    });

    const questions = [
      { text: "Which organelle produces ATP?", correct: 1, points: 10, difficulty: "EASY" },
      { text: "What does chlorophyll absorb?", correct: 2, points: 20, difficulty: "MEDIUM" },
      { text: "How many chromosomes do humans have?", correct: 0, points: 30, difficulty: "HARD" },
    ];

    for (let i = 0; i < questions.length; i++) {
      const question = questions[i]!;
      await prisma.mCQQuestion.create({
        data: {
          id: ids.questionIds[i]!,
          examId: ids.exam,
          questionText: question.text,
          optionsJson: JSON.stringify([
            { index: 0, text: "Option A" },
            { index: 1, text: "Option B" },
            { index: 2, text: "Option C" },
            { index: 3, text: "Option D" },
          ]),
          correctIndex: question.correct,
          difficulty: question.difficulty,
          topicTag: "Self Test",
          points: question.points,
          orderIndex: i,
        },
      });
    }

    await prisma.labMachine.create({
      data: {
        systemNo: ids.machine,
        machineName: "Self Test Machine",
        macAddress: mac,
        ipAddress: "127.0.0.1",
        hardwareToken: `selftest-${suffix}-hardware-token`,
        isActive: true,
      },
    });

    await prisma.rosterEntry.create({
      data: {
        id: ids.roster,
        examId: ids.exam,
        fullName: "Self Test Student",
        registerNumber: `ST${suffix.slice(0, 6).toUpperCase()}`,
        year: "I Year",
      },
    });

    await prisma.studentSession.create({
      data: {
        id: ids.session,
        examId: ids.exam,
        rosterId: ids.roster,
        systemNo: ids.machine,
        status: "SUBMITTED",
        startedAt: new Date(Date.now() - 600_000),
        submittedAt: new Date(),
      },
    });

    // Two correct answers (10 + 20) and one wrong (0).
    for (let i = 0; i < questions.length; i++) {
      const question = questions[i]!;
      const correct = i < 2;
      await prisma.answerRecord.create({
        data: {
          sessionId: ids.session,
          questionId: ids.questionIds[i]!,
          chosenIndex: correct ? question.correct : (question.correct + 1) % 4,
          seq: i + 1,
          timeSpentMs: 5000,
          difficulty: question.difficulty,
        },
      });
    }

    await prisma.violationEvent.create({
      data: {
        id: ids.violation,
        sessionId: ids.session,
        systemNo: ids.machine,
        violationType: "TAB_SWITCH",
        source: "CLIENT",
        confidence: 1,
        prevHash: "0000000000000000",
        recordHash: crypto.randomBytes(16).toString("hex"),
      },
    });

    const result = await reconcileSession(ids.session);
    const ok =
      result.rawScore === 30 &&
      result.finalScore < result.rawScore &&
      result.finalScore >= 0 &&
      result.violationDeduction > 0 &&
      result.totalPossible === 60;

    return {
      name: "deferred-grading",
      ok,
      detail: `raw=${result.rawScore}, deduction=${result.violationDeduction}, final=${result.finalScore}, total=${result.totalPossible}`,
    };
  } finally {
    const cleanup = [
      () => prisma.certificate.deleteMany({ where: { examId: ids.exam } }),
      () => prisma.answerRecord.deleteMany({ where: { sessionId: ids.session } }),
      () => prisma.violationEvent.deleteMany({ where: { sessionId: ids.session } }),
      () => prisma.studentSession.deleteMany({ where: { id: ids.session } }),
      () => prisma.seatAllocation.deleteMany({ where: { examId: ids.exam } }),
      () => prisma.rosterEntry.deleteMany({ where: { examId: ids.exam } }),
      () => prisma.mCQQuestion.deleteMany({ where: { examId: ids.exam } }),
      () => prisma.exam.deleteMany({ where: { id: ids.exam } }),
      () => prisma.labMachine.deleteMany({ where: { systemNo: ids.machine } }),
      () => prisma.teacher.deleteMany({ where: { id: ids.teacher } }),
    ];
    for (const step of cleanup) {
      try {
        await step();
      } catch {
        /* cleanup is best-effort — never fail the check on it */
      }
    }
  }
}

async function checkWalMode(): Promise<Check> {
  const rows = await prisma.$queryRawUnsafe<Array<{ journal_mode: string }>>("PRAGMA journal_mode");
  const mode = (rows[0]?.journal_mode ?? "").toLowerCase();
  return { name: "sqlite-wal", ok: mode === "wal", detail: `journal_mode=${mode || "unknown"}` };
}

selftestRouter.get("/api/test/selftest", async (_req, res) => {
  if (process.env.PROCTIFY_SELFTEST !== "1") {
    res.status(404).json({ error: "Not found" });
    return;
  }

  const checks: Check[] = [];
  const run = async (name: string, fn: () => Check | Promise<Check>): Promise<void> => {
    try {
      checks.push(await fn());
    } catch (error) {
      checks.push({ name, ok: false, detail: (error as Error).message });
    }
  };

  await run("pdf-extraction", checkPdfExtraction);
  await run("mcq-generation", checkMcqGeneration);
  await run("deferred-grading", checkDeferredGrading);
  await run("sqlite-wal", checkWalMode);

  const ok = checks.every((check) => check.ok);
  logger.info(`SELFTEST_${ok ? "PASSED" : "FAILED"}`, { checks });
  res.status(ok ? 200 : 500).json({ ok, checks, version: process.env.APP_VERSION ?? "1.3.0" });
});
