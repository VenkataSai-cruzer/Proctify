// ============================================================
// Proctify — MCQ Management Routes
// ============================================================
// PDF handling never depends on the pdf-parse fixture files: extraction goes
// through services/pdfExtract (packaging-safe), and generation through
// services/mcqService (AI when a key is configured, deterministic offline
// rules otherwise). Both paths save into the exam bank.
// ============================================================

import { Router, type RequestHandler } from "express";
import multer from "multer";
import { prisma } from "../utils/prismaClient";
import { requireTeacher } from "../middleware/auth";
import { MCQQuestionSchema } from "@secureassess/shared";
import { z } from "zod";
import { logger } from "../utils/logger";
import { extractPdfText, PdfTextExtractionError } from "../services/pdfExtract";
import { generateMcqSet } from "../services/mcqService";

export const mcqRouter = Router();
mcqRouter.use(requireTeacher);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

const POINTS: Record<string, number> = { EASY: 10, MEDIUM: 20, HARD: 30 };

// GET /api/mcq/:examId  — list all questions for exam
mcqRouter.get("/:examId", async (req, res) => {
  const { teacherId } = req.teacher!;
  const exam = await prisma.exam.findFirst({ where: { id: req.params.examId, teacherId } });
  if (!exam) { res.status(404).json({ error: "Exam not found" }); return; }

  const questions = await prisma.mCQQuestion.findMany({
    where: { examId: req.params.examId },
    orderBy: { orderIndex: "asc" },
  });
  res.json({ questions });
});

// POST /api/mcq/:examId/manual  — manually add a single question
mcqRouter.post("/:examId/manual", async (req, res) => {
  const { teacherId } = req.teacher!;
  const exam = await prisma.exam.findFirst({ where: { id: req.params.examId, teacherId } });
  if (!exam) { res.status(404).json({ error: "Exam not found" }); return; }

  const parsed = MCQQuestionSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Validation failed", issues: parsed.error.issues });
    return;
  }
  const { questionText, options, correctIndex, difficulty, topicTag } = parsed.data;

  const count = await prisma.mCQQuestion.count({ where: { examId: req.params.examId } });
  const question = await prisma.mCQQuestion.create({
    data: {
      examId: req.params.examId,
      questionText,
      optionsJson: JSON.stringify(options),
      correctIndex,
      difficulty,
      topicTag,
      points: POINTS[difficulty] ?? 10,
      orderIndex: count,
    },
  });
  res.status(201).json({ question });
});

// PATCH /api/mcq/:examId/:questionId  — edit a question
mcqRouter.patch("/:examId/:questionId", async (req, res) => {
  const { teacherId } = req.teacher!;
  const exam = await prisma.exam.findFirst({ where: { id: req.params.examId, teacherId } });
  if (!exam) { res.status(404).json({ error: "Exam not found" }); return; }

  const parsed = MCQQuestionSchema.partial().safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Validation failed", issues: parsed.error.issues });
    return;
  }
  const { options, ...rest } = parsed.data;

  const updated = await prisma.mCQQuestion.update({
    where: { id: req.params.questionId },
    data: {
      ...rest,
      ...(options ? { optionsJson: JSON.stringify(options) } : {}),
      ...(rest.difficulty ? { points: POINTS[rest.difficulty] ?? 10 } : {}),
    },
  });
  res.json({ question: updated });
});

// DELETE /api/mcq/:examId/:questionId
mcqRouter.delete("/:examId/:questionId", async (req, res) => {
  await prisma.mCQQuestion.delete({ where: { id: req.params.questionId } }).catch(() => null);
  res.json({ deleted: true });
});

// POST /api/mcq/:examId/extract-pdf  — extract text from a PDF
mcqRouter.post("/:examId/extract-pdf", upload.single("pdf") as unknown as RequestHandler, async (req, res) => {
  const { teacherId } = req.teacher!;
  const exam = await prisma.exam.findFirst({ where: { id: req.params.examId, teacherId } });
  if (!exam) { res.status(404).json({ error: "Exam not found" }); return; }
  if (!req.file) { res.status(400).json({ error: "No PDF uploaded" }); return; }

  try {
    const extraction = await extractPdfText(req.file.buffer);
    res.json({
      text: extraction.text,
      pages: extraction.pages,
      wordCount: extraction.wordCount,
      method: extraction.method,
    });
  } catch (err: unknown) {
    const status = err instanceof PdfTextExtractionError ? 422 : 400;
    res.status(status).json({
      error: err instanceof Error ? err.message : "PDF parse failed",
      code: err instanceof PdfTextExtractionError ? err.code : "PDF_PARSE_FAILED",
    });
  }
});

// POST /api/mcq/:examId/generate-from-pdf
// Extract → generate → save into the exam bank in one request. This is the
// path the Teacher UI uses; it works identically in dev and in the packaged
// .exe because it never touches pdf-parse's fixture files.
mcqRouter.post(
  "/:examId/generate-from-pdf",
  upload.single("pdf") as unknown as RequestHandler,
  async (req, res) => {
    const { teacherId } = req.teacher!;
    const exam = await prisma.exam.findFirst({ where: { id: req.params.examId, teacherId } });
    if (!exam) { res.status(404).json({ error: "Exam not found" }); return; }
    if (!req.file) { res.status(400).json({ error: "No PDF uploaded" }); return; }

    const body = req.body as Record<string, string | undefined>;
    const targetCount = Math.max(5, Math.min(100, Number(body.targetCount) || 20));

    let dist = { easy: 40, medium: 40, hard: 20 };
    if (body.distribution) {
      try {
        const parsed = JSON.parse(body.distribution) as { easy?: number; medium?: number; hard?: number };
        dist = {
          easy: Number(parsed.easy ?? 40),
          medium: Number(parsed.medium ?? 40),
          hard: Number(parsed.hard ?? 20),
        };
      } catch {
        /* keep defaults */
      }
    }

    try {
      const extraction = await extractPdfText(req.file.buffer);

      const result = await generateMcqSet({
        pdfText: extraction.text,
        targetCount,
        mode: body.mode === "online" ? "online" : "offline",
        onlineProvider: (body.provider as "openai" | "groq" | "gemini" | undefined) ?? undefined,
        apiKey: body.apiKey || undefined,
        offlineModel: body.offlineModel || undefined,
        difficultyDistribution: dist,
      });

      const startIndex = await prisma.mCQQuestion.count({ where: { examId: req.params.examId } });
      if (result.questions.length > 0) {
        await prisma.mCQQuestion.createMany({
          data: result.questions.map((question, index) => ({
            examId: req.params.examId,
            questionText: question.questionText,
            optionsJson: JSON.stringify(question.options),
            correctIndex: question.correctIndex,
            difficulty: question.difficulty,
            topicTag: question.topicTag,
            points: POINTS[question.difficulty] ?? 10,
            orderIndex: startIndex + index,
          })),
        });
      }

      const total = await prisma.mCQQuestion.count({ where: { examId: req.params.examId } });
      logger.info("MCQ generation complete", {
        examId: req.params.examId,
        source: result.source,
        imported: result.questions.length,
        method: extraction.method,
      });

      res.status(201).json({
        imported: result.questions.length,
        totalQuestions: total,
        source: result.source,
        note: result.note,
        pages: extraction.pages,
        wordCount: extraction.wordCount,
        extractionMethod: extraction.method,
        questions: result.questions,
      });
    } catch (err: unknown) {
      const status = err instanceof PdfTextExtractionError ? 422 : 400;
      logger.warn("MCQ generation failed", {
        examId: req.params.examId,
        error: err instanceof Error ? err.message : String(err),
      });
      res.status(status).json({
        error: err instanceof Error ? err.message : "Generation failed",
        code: err instanceof PdfTextExtractionError ? err.code : "MCQ_GENERATION_FAILED",
      });
    }
  }
);

// POST /api/mcq/:examId/bulk-import  — import AI-generated questions after review
mcqRouter.post("/:examId/bulk-import", async (req, res) => {
  const { teacherId } = req.teacher!;
  const exam = await prisma.exam.findFirst({ where: { id: req.params.examId, teacherId } });
  if (!exam) { res.status(404).json({ error: "Exam not found" }); return; }

  const schema = z.object({ questions: z.array(MCQQuestionSchema) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Validation failed", issues: parsed.error.issues });
    return;
  }

  const startIndex = await prisma.mCQQuestion.count({ where: { examId: req.params.examId } });

  await prisma.mCQQuestion.createMany({
    data: parsed.data.questions.map((q, i) => ({
      examId: req.params.examId,
      questionText: q.questionText,
      optionsJson: JSON.stringify(q.options),
      correctIndex: q.correctIndex,
      difficulty: q.difficulty,
      topicTag: q.topicTag,
      points: POINTS[q.difficulty] ?? 10,
      orderIndex: startIndex + i,
    })),
  });

  const total = await prisma.mCQQuestion.count({ where: { examId: req.params.examId } });
  res.status(201).json({ imported: parsed.data.questions.length, totalQuestions: total });
});
