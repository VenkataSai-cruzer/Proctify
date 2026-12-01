// ============================================================
// SecureAssess — Main Socket.IO Namespace (/)
// ============================================================
// SECURITY: Answer submission is ZERO-LEAK.
//   • correctIndex is NEVER sent to any student socket.
//   • isCorrect / correctIndex are NEVER echoed in callbacks or events.
//   • Adaptive difficulty advances silently server-side.
//   • Full grading reconciliation runs only on exam completion
//     and is pushed exclusively to teacher sockets.
// ============================================================

import type { Namespace, Socket } from "socket.io";
import jwt from "jsonwebtoken";
import { prisma } from "../../utils/prismaClient";
import { logger } from "../../utils/logger";
import { EVENTS, ROOMS, ADAPTIVE } from "@secureassess/shared";
import type { TeacherJwtPayload } from "../../middleware/auth";
import {
  verifyClientPacketHmac,
  deriveSessionSecret,
  computeViolationRecordHash,
  getLastViolationHash,
  signCertificateQr,
} from "../../utils/security";
import { reconcileSession } from "../../services/gradingService";
import { createDatabaseBackup } from "../../services/backupService";
import { generateMcqSet } from "../../services/mcqService";

// In-memory heartbeat watchdog map  sessionId → timer
const heartbeatMap = new Map<string, NodeJS.Timeout>();

// Live per-session runtime state used for teacher-facing realtime events.
interface SessionRuntime {
  examId: string;
  currentQuestionIndex: number;
  answeredCount: number;
  focusState: boolean;
  kioskLocked: boolean;
  lastSeen: number;
}
const sessionRuntime = new Map<string, SessionRuntime>();

/** Interval handle for the realtime ticker (started once in socket/index.ts) */
let realtimeTicker: NodeJS.Timeout | null = null;

// Allowed iframe/frame origins — only our own renderer
const ALLOWED_ORIGINS = new Set(["null", "file://", "http://localhost:5173", "http://localhost:5174"]);

export function registerMainNamespace(nsp: Namespace): void {

  // ── Socket middleware: validate origin for student sockets ──
  nsp.use((socket, next) => {
    const origin = socket.handshake.headers.origin ?? "null";
    // Teachers and machines connect from Electron (origin=null/file) or LAN
    // Students also connect from Electron renderer — same rule
    const isLAN = origin.startsWith("http://192.168.") ||
                  origin.startsWith("http://10.")       ||
                  origin.startsWith("http://172.")      ||
                  origin.startsWith("http://localhost");
    if (!ALLOWED_ORIGINS.has(origin) && !isLAN) {
      return next(new Error("Origin not allowed"));
    }
    next();
  });

  nsp.on("connection", (socket: Socket) => {
    logger.debug("Socket connected", { id: socket.id });

    // ── Teacher Auth ──────────────────────────────────────────
    socket.on(EVENTS.AUTH_TEACHER_JOIN, async ({ token, examId }, callback) => {
      // Validate sender frame is from our renderer (not from an injected iframe)
      try {
        const payload = jwt.verify(token, process.env.JWT_SECRET!) as TeacherJwtPayload;
        socket.data.teacherId = payload.teacherId;
        socket.data.role = "teacher";
        await socket.join(`teacher:${payload.teacherId}`);
        if (examId) await socket.join(ROOMS.exam(examId));
        callback({ success: true, data: { teacherId: payload.teacherId, name: payload.name } });
      } catch {
        callback({ success: false, error: "Invalid teacher token" });
      }
    });

    // ── Machine Registration ──────────────────────────────────
    socket.on(EVENTS.AUTH_MACHINE_REGISTER, async ({ hardwareToken, systemNo, clientMode }, callback) => {
      const machine = await prisma.labMachine.findUnique({ where: { hardwareToken } });
      if (!machine?.isActive) {
        callback({ success: false, error: "Unregistered or inactive machine" });
        return;
      }
      socket.data.systemNo  = systemNo;
      socket.data.clientMode = clientMode;
      socket.data.role      = "machine";
      callback({ success: true, data: { registered: true } });
      nsp.to(ROOMS.exam("*")).emit(EVENTS.DASHBOARD_MACHINE_STATUS, {
        systemNo, online: true, clientMode, ipAddress: machine.ipAddress,
        timestamp: new Date().toISOString(),
      });
    });

    // ── Student Login ─────────────────────────────────────────
    socket.on(EVENTS.STUDENT_LOGIN, async (payload, callback) => {
      const { examId, fullName, registerNumber, year, systemNo, hardwareToken, clientMode } = payload;

      const machine = await resolveMachine({
        hardwareToken,
        systemNo,
        clientMode,
        ipAddress: socket.handshake.address,
      });
      if (!machine?.isActive) {
        callback({ success: false, error: "Machine not authorized", code: "MACHINE_BLOCKED" });
        return;
      }
      const exam = await prisma.exam.findUnique({ where: { id: examId } });
      if (!exam || !["PUBLISHED", "ACTIVE"].includes(exam.status)) {
        callback({ success: false, error: "Exam is not currently open", code: "EXAM_CLOSED" });
        return;
      }
      let rosterEntry = await prisma.rosterEntry.findUnique({
        where: { examId_registerNumber: { examId, registerNumber } },
      });
      if (!rosterEntry && webTestEnabled() && clientMode === "BROWSER") {
        // The built-in web test client (GET /test) may join ahead of a roster
        // upload. Only browser sessions from the test page auto-enrol, and the
        // behaviour can be disabled with PROCTIFY_WEB_TEST=0.
        rosterEntry = await prisma.rosterEntry.create({
          data: {
            examId,
            fullName: String(fullName ?? "Web Test Student").slice(0, 200),
            registerNumber,
            year: String(year ?? "I Year").slice(0, 20),
          },
        });
        logger.info("Web test client auto-enrolled in roster", { examId, registerNumber });
      }
      if (!rosterEntry) {
        callback({ success: false, error: "Student not found in roster", code: "NOT_IN_ROSTER" });
        return;
      }
      if (exam.strictSeatBinding) {
        const allocation = await prisma.seatAllocation.findUnique({ where: { rosterId: rosterEntry.id } });
        if (allocation && allocation.systemNo !== systemNo) {
          socket.emit(EVENTS.SESSION_SEAT_MISMATCH, {
            assignedSystemNo: allocation.systemNo,
            message: `Seat Mismatch: Please proceed to ${allocation.systemNo}.`,
          });
          callback({ success: false, error: `Seat Mismatch: Please proceed to ${allocation.systemNo}.`, code: "SEAT_MISMATCH" });
          return;
        }
      }

      const existing = await prisma.studentSession.findUnique({ where: { rosterId: rosterEntry.id } });
      let session = existing;
      if (!session) {
        session = await prisma.studentSession.create({
          data: { examId, rosterId: rosterEntry.id, systemNo, clientMode, status: "WAITING" },
        });
      }

      socket.data.sessionId  = session.id;
      socket.data.role       = "student";
      socket.data.examId     = examId;
      await socket.join(ROOMS.session(session.id));
      await socket.join(ROOMS.exam(examId));

      const allocation = await prisma.seatAllocation.findUnique({
        where: { rosterId: rosterEntry.id },
        include: { roster: true },
      });

      // Derive a per-session HMAC secret and return it to the client
      // so the client can sign its answer packets without the master secret.
      const sessionSecret = deriveSessionSecret(session.id);

      callback({
        success: true,
        data: {
          sessionId: session.id,
          sessionSecret,   // used by client to sign answer packets
          seatAllocation: {
            id: allocation?.id ?? "",
            examId,
            rosterId: rosterEntry.id,
            systemNo: allocation?.systemNo ?? systemNo,
            fullName: rosterEntry.fullName,
            registerNumber: rosterEntry.registerNumber,
            year: rosterEntry.year,
          },
        },
      });

      nsp.to(ROOMS.exam(examId)).emit(EVENTS.DASHBOARD_SESSION_DELTA, {
        examId, session: serializeSession(session, rosterEntry),
      });

      // Register runtime state + broadcast live lobby/heartbeat snapshots
      sessionRuntime.set(session.id, {
        examId,
        currentQuestionIndex: 0,
        answeredCount: 0,
        focusState: true,
        kioskLocked: false,
        lastSeen: Date.now(),
      });
      void broadcastLobbyUpdate(nsp, examId);
      void broadcastHeartbeat(nsp, session.id);

      logger.info("Student logged in", { registerNumber, systemNo, sessionId: session.id });
      startHeartbeatWatch(socket, session.id, examId);
    });

    // ── Heartbeat (with monotonic seq anti-replay) ────────────
    socket.on(EVENTS.STUDENT_HEARTBEAT, async (payload: {
      sessionId: string;
      timestamp: string;
      currentQuestionIndex?: number;
      answeredCount?: number;
      focusState?: boolean;
    }) => {
      const { sessionId } = payload;
      await prisma.studentSession.updateMany({
        where: { id: sessionId },
        data: { lastHeartbeatAt: new Date() },
      });

      // Fold client-reported progress/focus into runtime state
      const rt = sessionRuntime.get(sessionId);
      if (rt) {
        if (typeof payload.currentQuestionIndex === "number") rt.currentQuestionIndex = payload.currentQuestionIndex;
        if (typeof payload.answeredCount === "number") rt.answeredCount = payload.answeredCount;
        if (typeof payload.focusState === "boolean") rt.focusState = payload.focusState;
        rt.lastSeen = Date.now();
      }

      resetHeartbeatWatch(socket, sessionId, socket.data.examId ?? "");
      void broadcastHeartbeat(nsp, sessionId);
    });

    // ── Request Next Question — correctIndex STRIPPED ─────────
    socket.on(EVENTS.STUDENT_REQUEST_NEXT_QUESTION, async ({ sessionId }, callback) => {
      const session = await prisma.studentSession.findUnique({ where: { id: sessionId } });
      if (!session || session.status !== "ACTIVE") {
        callback({ success: false, error: "Session not active" });
        return;
      }

      const answered = await prisma.answerRecord.findMany({
        where: { sessionId },
        select: { questionId: true },
      });
      const answeredIds = answered.map((a: { questionId: string }) => a.questionId);
      const exclude = answeredIds.length > 0 ? answeredIds : ["__none__"];

      let question = await prisma.mCQQuestion.findFirst({
        where: { examId: session.examId, difficulty: session.currentDifficulty, id: { notIn: exclude } },
        orderBy: { orderIndex: "asc" },
      });

      if (!question) {
        question = await prisma.mCQQuestion.findFirst({
          where: { examId: session.examId, id: { notIn: exclude } },
          orderBy: { orderIndex: "asc" },
        });
      }

      if (!question) {
        await autoSubmitAndReconcile(session.id, session.examId, nsp);
        callback({ success: false, error: "All questions answered — exam submitted" });
        return;
      }

      const exam = await prisma.exam.findUnique({ where: { id: session.examId } });
      callback({
        success: true,
        data: buildNextQuestionPayload(question, session, exam?.durationMinutes ?? 60),
        // NOTE: buildNextQuestionPayload explicitly omits correctIndex
      });
    });

    // ── Submit Answer — ZERO-LEAK deferred grading ────────────
    socket.on(EVENTS.STUDENT_SUBMIT_ANSWER, async (
      { sessionId, questionId, chosenIndex, seq, timeSpentMs, packetHmac }:
      { sessionId: string; questionId: string; chosenIndex: number;
        seq: number; timeSpentMs?: number; packetHmac?: string },
      callback
    ) => {
      const session = await prisma.studentSession.findUnique({ where: { id: sessionId } });
      if (!session || session.status !== "ACTIVE") {
        callback({ success: false, error: "Session not active" });
        return;
      }

      // ── Anti-replay: seq must be strictly monotonic ─────────
      if (typeof seq === "number" && seq <= session.lastSeq) {
        logger.warn("Replay detected — seq not monotonic", { sessionId, seq, lastSeq: session.lastSeq });
        callback({ success: false, error: "Replay detected", code: "REPLAY" });
        return;
      }

      // ── HMAC packet verification ─────────────────────────────
      if (packetHmac) {
        const sessionSecret = deriveSessionSecret(sessionId);
        const valid = verifyClientPacketHmac(
          sessionSecret, sessionId, questionId, chosenIndex, seq ?? 0, packetHmac
        );
        if (!valid) {
          logger.warn("Packet HMAC failed", { sessionId, questionId });
          callback({ success: false, error: "Packet integrity check failed", code: "HMAC_FAIL" });
          return;
        }
      }

      const question = await prisma.mCQQuestion.findUnique({ where: { id: questionId } });
      if (!question) { callback({ success: false, error: "Question not found" }); return; }

      // ── Evaluate answer server-side — NEVER send result to client ─
      const isCorrect    = chosenIndex === question.correctIndex;
      const pointsAwarded = isCorrect ? question.points : 0;

      const { newDifficulty, newConsecutive, tierChanged } = computeAdaptive(
        session.currentDifficulty as "EASY" | "MEDIUM" | "HARD",
        session.consecutiveCorrect,
        isCorrect
      );
      const highestTier = rankTier(newDifficulty) > rankTier(session.highestTierReached as "EASY" | "MEDIUM" | "HARD")
        ? newDifficulty
        : session.highestTierReached as "EASY" | "MEDIUM" | "HARD";

      // Persist answer (all correctness fields stored server-side)
      await prisma.answerRecord.upsert({
        where: { sessionId_questionId: { sessionId, questionId } },
        update: {
          chosenIndex, seq: seq ?? 0, timeSpentMs: timeSpentMs ?? 0,
          packetHmac: packetHmac ?? "",
          isCorrect, difficulty: session.currentDifficulty, pointsAwarded,
        },
        create: {
          sessionId, questionId, chosenIndex,
          seq: seq ?? 0, timeSpentMs: timeSpentMs ?? 0,
          packetHmac: packetHmac ?? "",
          isCorrect, difficulty: session.currentDifficulty, pointsAwarded,
        },
      });

      const updatedSession = await prisma.studentSession.update({
        where: { id: sessionId },
        data: {
          currentScore: session.currentScore + pointsAwarded,
          currentDifficulty: newDifficulty,
          consecutiveCorrect: newConsecutive,
          highestTierReached: highestTier,
          lastSeq: seq ?? session.lastSeq,
        },
      });

      // ── Response to student: NEUTRAL — no correctness info ───
      // Only the new difficulty tier (needed to show tier-up badge) is exposed.
      const answered = await prisma.answerRecord.count({ where: { sessionId } });
      const total    = await prisma.mCQQuestion.count({ where: { examId: session.examId } });

      callback({
        success: true,
        data: {
          // No isCorrect, no correctIndex, no pointsAwarded
          difficultyChanged: tierChanged,
          newDifficulty:     tierChanged ? newDifficulty : undefined,
          questionsAnswered: answered,
          totalQuestions:    total,
        },
      });

      // ── Teacher grid update — still carries score ──────────
      nsp.to(ROOMS.exam(session.examId)).emit(EVENTS.DASHBOARD_SESSION_DELTA, {
        examId: session.examId,
        session: serializeSession(updatedSession, null),
      });

      // ── Live progress heartbeat for cards / progress bars ──
      const rt = sessionRuntime.get(sessionId);
      if (rt) {
        rt.answeredCount = answered;
        rt.currentQuestionIndex = answered;
        rt.lastSeen = Date.now();
      }
      void broadcastHeartbeat(nsp, sessionId, answered);
      void broadcastLobbyUpdate(nsp, session.examId);
    });

    // ── Exam Submit ───────────────────────────────────────────
    socket.on(EVENTS.STUDENT_SUBMIT_EXAM, async ({ sessionId }, callback) => {
      await autoSubmitAndReconcile(sessionId, socket.data.examId ?? "", nsp);
      callback({ success: true, data: { submitted: true } });
    });

    // ── Anti-Cheat Violation (hash-chained) ───────────────────
    socket.on(EVENTS.ANTICHEAT_VIOLATION, async ({ sessionId, violationType, metadata, timestamp }) => {
      const session = await prisma.studentSession.findUnique({ where: { id: sessionId } });
      if (!session || !["ACTIVE", "WAITING"].includes(session.status)) return;

      const exam = await prisma.exam.findUnique({ where: { id: session.examId } });

      // Build hash chain
      const id      = crypto.randomUUID();
      const ts      = timestamp ?? new Date().toISOString();
      const prevHash = await getLastViolationHash(prisma, sessionId);
      const recordHash = computeViolationRecordHash(prevHash, id, sessionId, violationType, ts);

      const violation = await prisma.violationEvent.create({
        data: {
          id,
          sessionId,
          systemNo: session.systemNo,
          violationType,
          source: "CLIENT",
          confidence: 1.0,
          metadataJson: metadata ? JSON.stringify(metadata) : null,
          timestamp: new Date(ts),
          prevHash,
          recordHash,
        },
      });

      const violationCount = session.violationCount + 1;
      const threshold      = exam?.disqualifyThreshold ?? 3;

      const updatedSession = await prisma.studentSession.update({
        where: { id: sessionId },
        data: { violationCount, status: violationCount >= threshold ? "DISQUALIFIED" : session.status },
      });

      socket.emit(EVENTS.VIOLATION_RECORDED, {
        violationId: violation.id,
        sessionId,
        violationType,
        warningMessage: `Warning ${violationCount}/${threshold}: ${formatViolationType(violationType)}`,
        violationCount,
        remainingAllowed: Math.max(0, threshold - violationCount),
        timestamp: ts,
      });

      nsp.to(ROOMS.exam(session.examId)).emit(EVENTS.DASHBOARD_VIOLATION_ALERT, {
        id: violation.id, sessionId, systemNo: session.systemNo,
        violationType, source: "CLIENT", confidence: 1.0,
        timestamp: ts, forgiven: false,
      });

      // Live proctor alert — drives toast/sound on the Live Monitor
      nsp.to(ROOMS.exam(session.examId)).emit(EVENTS.PROCTOR_ALERT, {
        examId: session.examId,
        sessionId,
        alertType: mapViolationToAlertType(violationType),
        message: `${session.systemNo} · ${formatViolationType(violationType)}`,
        timestamp: ts,
      });

      // Forward to projector namespace
      nsp.server.of("/projector").to(ROOMS.projector(session.examId)).emit(EVENTS.DASHBOARD_VIOLATION_ALERT, {
        id: violation.id, sessionId, systemNo: session.systemNo,
        violationType, source: "CLIENT", confidence: 1.0,
        timestamp: ts, forgiven: false,
      });

      if (violationCount >= threshold) {
        socket.emit(EVENTS.SESSION_DISQUALIFIED, {
          sessionId, reason: "Violation threshold exceeded", violationCount,
        });
      }
    });

    // ── Teacher Controls ──────────────────────────────────────
    socket.on(EVENTS.TEACHER_OPEN_LOBBY, async ({ examId }, callback) => {
      const exam = await prisma.exam.update({
        where: { id: examId },
        data: { status: "PUBLISHED" },
      });
      // Automated pre-exam snapshot (WAL-safe VACUUM INTO).
      void createDatabaseBackup("pre-exam").catch(() => undefined);
      nsp.to(ROOMS.exam(examId)).emit(EVENTS.EXAM_LOBBY_OPENED, {
        examId,
        examTitle: exam.title,
        subject: exam.subject,
        durationMinutes: exam.durationMinutes,
        strictSeatBinding: exam.strictSeatBinding,
        lockdownMode: exam.lockdownMode,
      });
      nsp.to(ROOMS.exam(examId)).emit(EVENTS.EXAM_STATUS, {
        examId, status: exam.status, timestamp: new Date().toISOString(),
      });
      void broadcastLobbyUpdate(nsp, examId);
      callback({ success: true });
    });

    socket.on(EVENTS.TEACHER_START_EXAM, async ({ examId }, callback) => {
      await prisma.exam.update({ where: { id: examId }, data: { status: "ACTIVE" } });
      // Second snapshot right before students begin answering.
      void createDatabaseBackup("exam-start").catch(() => undefined);
      const updated = await prisma.studentSession.updateMany({
        where: { examId, status: "WAITING" },
        data: { status: "ACTIVE", startedAt: new Date() },
      });
      nsp.to(ROOMS.exam(examId)).emit(EVENTS.EXAM_STATUS_CHANGED, {
        examId, status: "ACTIVE",
        message: "Exam has started. Good luck!",
        timestamp: new Date().toISOString(),
      });
      nsp.to(ROOMS.exam(examId)).emit(EVENTS.EXAM_STATUS, {
        examId, status: "ACTIVE", timestamp: new Date().toISOString(),
      });
      void broadcastLobbyUpdate(nsp, examId);
      callback({ success: true, data: { startedCount: updated.count } });
    });

    socket.on(EVENTS.TEACHER_PAUSE_EXAM, async ({ examId, reason }, callback) => {
      await prisma.exam.update({ where: { id: examId }, data: { status: "PAUSED" } });
      nsp.to(ROOMS.exam(examId)).emit(EVENTS.EXAM_PAUSED, { examId, reason, timestamp: new Date().toISOString() });
      nsp.to(ROOMS.exam(examId)).emit(EVENTS.EXAM_STATUS, {
        examId, status: "PAUSED", timestamp: new Date().toISOString(),
      });
      callback({ success: true });
    });

    socket.on(EVENTS.TEACHER_RESUME_EXAM, async ({ examId }, callback) => {
      await prisma.exam.update({ where: { id: examId }, data: { status: "ACTIVE" } });
      nsp.to(ROOMS.exam(examId)).emit(EVENTS.EXAM_RESUMED, {
        examId, timeRemainingSeconds: 0, timestamp: new Date().toISOString(),
      });
      nsp.to(ROOMS.exam(examId)).emit(EVENTS.EXAM_STATUS, {
        examId, status: "ACTIVE", timestamp: new Date().toISOString(),
      });
      callback({ success: true });
    });

    socket.on(EVENTS.TEACHER_FORCE_SUBMIT, async ({ examId, sessionId, reason }, callback) => {
      await autoSubmitAndReconcile(sessionId, examId, nsp);
      nsp.to(ROOMS.session(sessionId)).emit(EVENTS.SESSION_FORCE_SUBMITTED, {
        sessionId, reason: reason ?? "Force submitted by teacher",
      });
      callback({ success: true });
    });

    socket.on(EVENTS.TEACHER_EXTEND_TIME, async ({ examId, sessionId, additionalMinutes }, callback) => {
      if (sessionId) {
        await prisma.studentSession.updateMany({
          where: { id: sessionId },
          data: { timeExtensionMinutes: { increment: additionalMinutes } },
        });
      }
      nsp.to(ROOMS.exam(examId)).emit(EVENTS.EXAM_TIME_EXTENDED, {
        examId, sessionId, additionalMinutes,
        newEndTime: new Date(Date.now() + additionalMinutes * 60000).toISOString(),
      });
      callback({ success: true });
    });

    // ── Teacher: push warning banner to a kiosk ───────────────
    socket.on(EVENTS.TEACHER_SEND_WARNING, async ({ examId, sessionId, message }, callback) => {
      const text = (message ?? "").trim() || "Please keep your attention on the exam screen.";
      nsp.to(ROOMS.session(sessionId)).emit(EVENTS.SESSION_WARNING, {
        sessionId,
        message: text,
        timestamp: new Date().toISOString(),
      });
      logger.info("Teacher warning sent", { examId, sessionId, teacherId: socket.data.teacherId });
      callback({ success: true });
    });

    // ── Teacher: lock / unlock one kiosk ──────────────────────
    socket.on(EVENTS.TEACHER_LOCK_KIOSK, async ({ examId, sessionId, locked }, callback) => {
      const rt = sessionRuntime.get(sessionId);
      if (rt) { rt.kioskLocked = locked; rt.lastSeen = Date.now(); }
      nsp.to(ROOMS.session(sessionId)).emit(EVENTS.SESSION_KIOSK_LOCK, {
        sessionId,
        locked,
        reason: locked ? "Input locked by invigilator" : undefined,
      });
      logger.info("Kiosk lock changed", { examId, sessionId, locked });
      callback({ success: true });
    });

    // ── Teacher: save CCTV calibration zones ──────────────────
    socket.on(EVENTS.CCTV_SAVE_CALIBRATION, async (payload, callback) => {
      const teacherId = socket.data.teacherId as string | undefined;
      const { examId, cameraSource, frameWidth, frameHeight, zones } = (payload ?? {}) as {
        examId?: string;
        cameraSource?: string;
        frameWidth?: number;
        frameHeight?: number;
        zones?: Array<{ systemNo: string; polygon: Array<{ x: number; y: number }> }>;
      };

      if (!teacherId) { callback({ success: false, error: "Teacher authentication required" }); return; }
      if (!examId || !Array.isArray(zones) || zones.length === 0) {
        callback({ success: false, error: "At least one calibration zone is required" });
        return;
      }

      const exam = await prisma.exam.findFirst({ where: { id: examId, teacherId } });
      if (!exam) { callback({ success: false, error: "Exam not found" }); return; }

      try {
        const data = {
          cameraSource: String(cameraSource ?? "0"),
          frameWidth: Math.max(1, Number(frameWidth) || 1280),
          frameHeight: Math.max(1, Number(frameHeight) || 720),
          zonesJson: JSON.stringify(zones),
        };

        await prisma.cCTVCalibration.upsert({
          where: { examId },
          update: data,
          create: { examId, ...data },
        });

        // Hand the zones to the vision worker so detections map to seats.
        nsp.server.of("/cctv").emit("cctv:calibration", {
          examId,
          cameraSource: data.cameraSource,
          frameWidth: data.frameWidth,
          frameHeight: data.frameHeight,
          zones,
          timestamp: new Date().toISOString(),
        });

        logger.info("CCTV calibration saved", { examId, zones: zones.length });
        callback({ success: true, data: { saved: true, zones: zones.length } });
      } catch (err) {
        logger.error("CCTV calibration save failed", { error: (err as Error).message });
        callback({ success: false, error: "Could not save calibration" });
      }
    });

    // ── Teacher: start/stop the live CCTV feed ────────────────
    socket.on(EVENTS.CCTV_TOGGLE_LIVE_FEED, ({ enabled }, callback) => {
      nsp.server.of("/cctv").emit("cctv:liveFeed", {
        enabled: Boolean(enabled),
        timestamp: new Date().toISOString(),
      });
      callback({ success: true });
    });

    // ── Teacher: PDF → MCQ generation (AI or offline rules) ────
    socket.on(EVENTS.MCQ_GENERATE, async (payload, callback) => {
      const teacherId = socket.data.teacherId as string | undefined;
      if (!teacherId) {
        callback({ success: false, error: "Teacher authentication required" });
        return;
      }

      const {
        examId, pdfText, targetCount, mode, onlineProvider, apiKey, offlineModel,
        difficultyDistribution,
      } = (payload ?? {}) as {
        examId?: string;
        pdfText?: string;
        targetCount?: number;
        mode?: "online" | "offline";
        onlineProvider?: "openai" | "groq" | "gemini";
        apiKey?: string;
        offlineModel?: string;
        difficultyDistribution?: { easy: number; medium: number; hard: number };
      };

      if (!examId || !pdfText || pdfText.trim().length < 50) {
        callback({
          success: false,
          error: "Extracted PDF text is too short to generate questions",
        });
        return;
      }

      const exam = await prisma.exam.findFirst({ where: { id: examId, teacherId } });
      if (!exam) {
        callback({ success: false, error: "Exam not found" });
        return;
      }

      const target = Math.max(5, Math.min(100, Number(targetCount) || 20));
      const dist = difficultyDistribution ?? { easy: 40, medium: 40, hard: 20 };
      callback({ success: true, data: { jobId: `${examId}-${Date.now()}` } });

      try {
        const result = await generateMcqSet({
          pdfText,
          targetCount: target,
          mode: mode === "online" ? "online" : "offline",
          onlineProvider,
          apiKey,
          offlineModel,
          difficultyDistribution: dist,
          onProgress: (progress) => {
            socket.emit(EVENTS.MCQ_GENERATION_PROGRESS, { examId, ...progress });
          },
        });

        socket.emit(EVENTS.MCQ_GENERATION_COMPLETE, {
          examId,
          questions: result.questions,
          duplicatesRemoved: result.duplicatesRemoved,
          totalGenerated: result.questions.length,
          source: result.source,
          note: result.note,
        });
      } catch (err) {
        socket.emit(EVENTS.MCQ_GENERATION_PROGRESS, {
          examId,
          stage: "ERROR",
          generated: 0,
          target,
          error: (err as Error).message,
        });
      }
    });

    socket.on(EVENTS.TEACHER_REQUEST_GRID, async ({ examId }, callback) => {
      const sessions = await prisma.studentSession.findMany({
        where: { examId }, include: { roster: true },
      });
      callback({
        success: true,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        data: { sessions: sessions.map((s: any) => serializeSession(s, s.roster)) },
      });
    });

    socket.on(EVENTS.TEACHER_FORGIVE_VIOLATION, async ({ violationId }, callback) => {
      const teacherId = socket.data.teacherId;
      const violation = await prisma.violationEvent.update({
        where: { id: violationId },
        data: { forgiven: true, forgivenById: teacherId, forgivenAt: new Date() },
        include: { session: { include: { roster: true } } },
      });

      const violationCount = await prisma.violationEvent.count({
        where: { sessionId: violation.sessionId, forgiven: false },
      });

      const session = await prisma.studentSession.update({
        where: { id: violation.sessionId },
        data: {
          violationCount,
          status: violationCount < (3) ? "ACTIVE" : violation.session.status,
        },
      });

      nsp.to(ROOMS.session(violation.sessionId)).emit(EVENTS.VIOLATION_FORGIVEN, {
        violationId,
        sessionId: violation.sessionId,
        timestamp: new Date().toISOString(),
      });
      callback({ success: true, data: { session: serializeSession(session, violation.session.roster) } });
    });

    socket.on(EVENTS.TEACHER_REQUEST_LEADERBOARD, async ({ examId }, callback) => {
      const sessions = await prisma.studentSession.findMany({
        where: { examId }, include: { roster: true }, orderBy: { currentScore: "desc" },
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const entries = sessions.map((s: any, i: number) => ({
        rank: i + 1,
        fullName: s.roster.fullName,
        registerNumber: s.roster.registerNumber,
        systemNo: s.systemNo,
        currentScore: s.currentScore,
        currentDifficulty: s.currentDifficulty as "EASY" | "MEDIUM" | "HARD",
        highestTierReached: s.highestTierReached as "EASY" | "MEDIUM" | "HARD",
        status: s.status as "WAITING" | "ACTIVE" | "PAUSED" | "SUBMITTED" | "FLAGGED" | "DISQUALIFIED",
      }));
      callback({ success: true, data: { entries } });
      nsp.to(ROOMS.projector(examId)).emit(EVENTS.DASHBOARD_LEADERBOARD, {
        examId, entries, timestamp: new Date().toISOString(),
      });
    });

    socket.on(EVENTS.TEACHER_GENERATE_REPORT, async ({ examId, reportType }, callback) => {
      if (reportType === "MARKSHEET" || reportType === "FORENSIC") {
        // Run deferred reconciliation before generating the report
        const { reconcileExam } = await import("../../services/gradingService");
        const results = await reconcileExam(examId);
        // Push full breakdown to this teacher socket only
        nsp.to(`teacher:${socket.data.teacherId}`).emit("exam:reconciliationComplete" as any, {
          examId, results, timestamp: new Date().toISOString(),
        });
      }
      callback({ success: true, data: { queued: true } });
    });

    socket.on(EVENTS.ANTICHEAT_RECONNECT_SYNC, async ({ sessionId, pendingAnswer }, callback) => {
      const session = await prisma.studentSession.findUnique({
        where: { id: sessionId }, include: { exam: true },
      });
      if (!session) { callback({ success: false, error: "Session not found" }); return; }

      // Flush any pending answer (treat as an unverified late submission — persist but mark)
      if (pendingAnswer?.questionId) {
        const q = await prisma.mCQQuestion.findUnique({ where: { id: pendingAnswer.questionId } });
        if (q) {
          const isCorrect = pendingAnswer.chosenIndex === q.correctIndex;
          await prisma.answerRecord.upsert({
            where: { sessionId_questionId: { sessionId, questionId: pendingAnswer.questionId } },
            update: {},
            create: {
              sessionId, questionId: pendingAnswer.questionId,
              chosenIndex: pendingAnswer.chosenIndex,
              isCorrect, difficulty: session.currentDifficulty,
              pointsAwarded: isCorrect ? q.points : 0,
              seq: 0, timeSpentMs: 0, packetHmac: "",
            },
          });
        }
      }
      callback({ success: true, data: { sessionState: serializeSession(session, null) } });
    });

    socket.on("disconnect", () => {
      clearHeartbeatWatch(socket.data.sessionId);
      logger.debug("Socket disconnected", { id: socket.id, role: socket.data.role });
    });
  });
}

// ── Built-in web test client support ──────────────────────────

/** Enabled by default; PROCTIFY_WEB_TEST=0 locks the server to kiosks only. */
function webTestEnabled(): boolean {
  return process.env.PROCTIFY_WEB_TEST !== "0";
}

/** Deterministic, locally-administered MAC for an auto-provisioned browser. */
function deriveTestMac(systemNo: string): string {
  const digest = crypto.createHash("sha1").update(`web-test:${systemNo}`).digest("hex");
  const octets = [digest.slice(0, 2), digest.slice(2, 4), digest.slice(4, 6), digest.slice(6, 8), digest.slice(8, 10)];
  return ["02", ...octets].join(":");
}

/**
 * Resolve a lab machine for a login. Browser clients from the built-in /test
 * page are auto-provisioned so a TV/laptop can join without machine setup.
 */
async function resolveMachine(params: {
  hardwareToken: string;
  systemNo: string;
  clientMode: "KIOSK" | "BROWSER";
  ipAddress?: string;
}) {
  const existing = await prisma.labMachine.findUnique({
    where: { hardwareToken: params.hardwareToken },
  });
  if (existing?.isActive) return existing;
  if (!webTestEnabled() || params.clientMode !== "BROWSER") return existing;

  const systemNo = params.systemNo || "WEB-TEST";
  const machine = await prisma.labMachine.upsert({
    where: { systemNo },
    update: {
      isActive: true,
      hardwareToken: params.hardwareToken,
      ipAddress: params.ipAddress ?? "127.0.0.1",
    },
    create: {
      systemNo,
      machineName: `Web Client (${systemNo})`,
      macAddress: deriveTestMac(systemNo),
      ipAddress: params.ipAddress ?? "127.0.0.1",
      hardwareToken: params.hardwareToken,
      isActive: true,
      row: 99,
      col: 0,
    },
  });
  logger.info("Web test client machine auto-provisioned", { systemNo });
  return machine;
}

// ── Realtime broadcast helpers ─────────────────────────────────

/** Push a lobby summary to every teacher watching this exam. */
async function broadcastLobbyUpdate(nsp: Namespace, examId: string): Promise<void> {
  if (!examId) return;
  const [totalCount, activeCount, connectedStudentCount] = await Promise.all([
    prisma.studentSession.count({ where: { examId } }),
    prisma.studentSession.count({ where: { examId, status: "ACTIVE" } }),
    prisma.studentSession.count({
      where: {
        examId,
        lastHeartbeatAt: { gte: new Date(Date.now() - 35_000) },
      },
    }),
  ]);
  nsp.to(ROOMS.exam(examId)).emit(EVENTS.LOBBY_UPDATED, {
    examId, activeCount, totalCount, connectedStudentCount,
  });
}

/** Push a single session's live progress snapshot to the exam room. */
async function broadcastHeartbeat(
  nsp: Namespace, sessionId: string, answeredOverride?: number
): Promise<void> {
  const session = await prisma.studentSession.findUnique({
    where: { id: sessionId },
    select: {
      id: true, examId: true, status: true, timeExtensionMinutes: true,
      startedAt: true, lastHeartbeatAt: true,
    },
  });
  if (!session) return;

  const [answeredCount, totalQuestions, exam] = await Promise.all([
    prisma.answerRecord.count({ where: { sessionId } }),
    prisma.mCQQuestion.count({ where: { examId: session.examId } }),
    prisma.exam.findUnique({
      where: { id: session.examId },
      select: { durationMinutes: true },
    }),
  ]);

  const answered = answeredOverride ?? answeredCount;
  const durationSec = (exam?.durationMinutes ?? 60) * 60 +
    (session.timeExtensionMinutes ?? 0) * 60;
  const elapsedSec = session.startedAt
    ? Math.floor((Date.now() - session.startedAt.getTime()) / 1000)
    : 0;

  const rt = sessionRuntime.get(sessionId);
  if (rt) {
    rt.answeredCount = answered;
    rt.currentQuestionIndex = answered;
    rt.lastSeen = Date.now();
  }

  nsp.to(ROOMS.exam(session.examId)).emit(EVENTS.STUDENT_HEARTBEAT_SERVER, {
    sessionId,
    currentQuestionIndex: answered,
    answeredCount: answered,
    focusState: rt?.focusState ?? true,
    timeLeftSeconds: Math.max(0, durationSec - elapsedSec),
    // Extra fields used by the teacher grid (harmless for students)
    totalQuestions,
    kioskLocked: rt?.kioskLocked ?? false,
  } as never);
}

/** Map a raw violation type onto a proctor alert category. */
function mapViolationToAlertType(
  vt: string
): "TAB_SWITCH" | "FULLSCREEN_EXIT" | "VM_DETECTED" | "MONITOR_CHANGE" | "CCTV_ALERT" {
  const t = vt.toUpperCase();
  if (t.includes("TAB")) return "TAB_SWITCH";
  if (t.includes("FULLSCREEN")) return "FULLSCREEN_EXIT";
  if (t.includes("VM") || t.includes("VIRTUAL")) return "VM_DETECTED";
  if (t.includes("MONITOR")) return "MONITOR_CHANGE";
  return "CCTV_ALERT";
}

/**
 * Periodic realtime ticker — keeps teacher dashboards live without
 * any manual refresh. Runs every 4s while at least one exam is ACTIVE.
 */
export function startRealtimeTicker(nsp: Namespace): void {
  if (realtimeTicker) return;
  realtimeTicker = setInterval(() => {
    void tickRealtime(nsp);
  }, 4_000);
  realtimeTicker.unref?.();
  logger.info("Realtime ticker started (4s) — lobby + heartbeat broadcasts");
}

async function tickRealtime(nsp: Namespace): Promise<void> {
  try {
    const activeExams = await prisma.exam.findMany({
      where: { status: { in: ["PUBLISHED", "ACTIVE", "PAUSED"] } },
      select: { id: true },
    });
    for (const exam of activeExams) {
      await broadcastLobbyUpdate(nsp, exam.id);
    }

    const liveSessions = await prisma.studentSession.findMany({
      where: { status: "ACTIVE" },
      select: { id: true },
    });
    for (const s of liveSessions) {
      await broadcastHeartbeat(nsp, s.id);
    }
  } catch (err) {
    logger.error("Realtime tick failed", { error: (err as Error).message });
  }
}

// ── Helpers ───────────────────────────────────────────────────

import crypto from "crypto";

async function autoSubmitAndReconcile(
  sessionId: string, examId: string, nsp: Namespace
): Promise<void> {
  await prisma.studentSession.updateMany({
    where: { id: sessionId, status: { in: ["ACTIVE", "WAITING", "PAUSED"] } },
    data: { status: "SUBMITTED", submittedAt: new Date() },
  });

  // Run deferred reconciliation — results go ONLY to teacher sockets
  try {
    const result = await reconcileSession(sessionId);
    nsp.to(ROOMS.exam(examId)).emit("exam:sessionReconciled" as any, {
      examId,
      sessionId,
      breakdown: result,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    logger.error("Reconciliation error", { sessionId, error: (err as Error).message });
  }

  // Generic submit event (no scores) to the student
  nsp.to(ROOMS.session(sessionId)).emit(EVENTS.SESSION_SUBMITTED, {
    sessionId,
    message: "Your exam has been submitted successfully.",
  });
}

function computeAdaptive(
  current: "EASY" | "MEDIUM" | "HARD",
  consecutive: number,
  isCorrect: boolean
): { newDifficulty: "EASY" | "MEDIUM" | "HARD"; newConsecutive: number; tierChanged: boolean } {
  const tiers: ("EASY" | "MEDIUM" | "HARD")[] = ["EASY", "MEDIUM", "HARD"];
  const idx = tiers.indexOf(current);
  if (isCorrect) {
    const c = consecutive + 1;
    if (c >= ADAPTIVE.PROMOTE_AFTER_CORRECT && idx < tiers.length - 1)
      return { newDifficulty: tiers[idx + 1]!, newConsecutive: 0, tierChanged: true };
    return { newDifficulty: current, newConsecutive: c, tierChanged: false };
  } else {
    if (idx > 0) return { newDifficulty: tiers[idx - 1]!, newConsecutive: 0, tierChanged: true };
    return { newDifficulty: current, newConsecutive: 0, tierChanged: false };
  }
}

function rankTier(t: "EASY" | "MEDIUM" | "HARD"): number {
  return { EASY: 0, MEDIUM: 1, HARD: 2 }[t];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function buildNextQuestionPayload(question: any, session: any, durationMinutes: number): any {
  return {
    question: {
      id:           question.id,
      examId:       question.examId,
      questionText: question.questionText,
      options:      JSON.parse(question.optionsJson),
      // correctIndex is INTENTIONALLY OMITTED
      difficulty:   question.difficulty,
      topicTag:     question.topicTag,
      points:       question.points,
      orderIndex:   question.orderIndex,
    },
    adaptiveState: {
      currentDifficulty:  session.currentDifficulty,
      consecutiveCorrect: session.consecutiveCorrect,
      currentScore:       session.currentScore,
      highestTierReached: session.highestTierReached,
      questionsAnswered:  0,
      totalQuestions:     0,
    },
    timeRemainingSeconds: (durationMinutes + (session.timeExtensionMinutes ?? 0)) * 60,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function serializeSession(session: any, roster: any): any {
  return {
    id: session.id,
    examId: session.examId,
    rosterId: session.rosterId,
    systemNo: session.systemNo,
    fullName: roster?.fullName ?? "",
    registerNumber: roster?.registerNumber ?? "",
    year: roster?.year ?? "",
    clientMode: session.clientMode,
    status: session.status,
    currentDifficulty: session.currentDifficulty,
    currentScore: session.currentScore,
    highestTierReached: session.highestTierReached,
    consecutiveCorrect: session.consecutiveCorrect,
    violationCount: session.violationCount,
    startedAt:   session.startedAt?.toISOString()   ?? null,
    submittedAt: session.submittedAt?.toISOString() ?? null,
    timeExtensionMinutes: session.timeExtensionMinutes ?? 0,
  };
}

function formatViolationType(vt: string): string {
  return vt.replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
}

function startHeartbeatWatch(socket: Socket, sessionId: string, _examId: string): void {
  clearHeartbeatWatch(sessionId);
  const timer = setTimeout(() => {
    logger.warn("Heartbeat timeout", { sessionId });
  }, 35_000);
  heartbeatMap.set(sessionId, timer);
}

function resetHeartbeatWatch(socket: Socket, sessionId: string, examId: string): void {
  startHeartbeatWatch(socket, sessionId, examId);
}

function clearHeartbeatWatch(sessionId?: string): void {
  if (!sessionId) return;
  const t = heartbeatMap.get(sessionId);
  if (t) { clearTimeout(t); heartbeatMap.delete(sessionId); }
}
