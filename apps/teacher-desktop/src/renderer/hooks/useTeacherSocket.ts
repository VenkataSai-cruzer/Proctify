// ============================================================
// SecureAssess Teacher Desktop — Socket.IO Hook
// Singleton socket for the teacher session. Wires all
// server→client events into the Zustand exam store.
// ============================================================

import { io, type Socket } from "socket.io-client";
import { useAuthStore } from "../store/authStore";
import { useExamStore } from "../store/examStore";
import { EVENTS } from "@secureassess/shared";
import type { StudentSession, ViolationEvent, LeaderboardEntry } from "@secureassess/shared";

let _socket: Socket | null = null;
let _serverUrl = "";
let _token = "";

function wireEvents(socket: Socket): void {
  const exam = () => useExamStore.getState();

  // ── Connection lifecycle ────────────────────────────────
  socket.on("connect", () => {
    exam().setSocketConnected(true);
    // Re-join exam room after reconnect
    const { activeExam } = exam();
    const { token } = useAuthStore.getState();
    if (activeExam && token) {
      socket.emit(EVENTS.AUTH_TEACHER_JOIN, { token, examId: activeExam.id }, () => {});
    }
  });

  socket.on("disconnect", () => {
    exam().setSocketConnected(false);
  });

  // ── Dashboard grid ──────────────────────────────────────
  socket.on(EVENTS.DASHBOARD_SESSION_GRID, ({ sessions }: { sessions: StudentSession[] }) => {
    exam().setSessions(sessions);
  });

  socket.on(EVENTS.DASHBOARD_SESSION_DELTA, ({ session }: { session: StudentSession }) => {
    exam().upsertSession(session);
  });

  socket.on(EVENTS.DASHBOARD_VIOLATION_ALERT, (v: ViolationEvent) => {
    exam().addViolation(v);
  });

  socket.on(EVENTS.DASHBOARD_LEADERBOARD, ({ entries }: { entries: LeaderboardEntry[] }) => {
    exam().setLeaderboard(entries);
  });

  // ── Realtime lobby + heartbeat ──────────────────────────
  socket.on(EVENTS.LOBBY_UPDATED, (payload: {
    examId: string;
    activeCount: number;
    totalCount: number;
    connectedStudentCount: number;
  }) => {
    exam().setLobbyStats(payload);
  });

  socket.on(EVENTS.STUDENT_HEARTBEAT_SERVER, (payload: {
    sessionId: string;
    currentQuestionIndex: number;
    answeredCount: number;
    focusState: boolean;
    timeLeftSeconds: number;
    totalQuestions?: number;
    kioskLocked?: boolean;
  }) => {
    exam().setBeat({
      sessionId: payload.sessionId,
      currentQuestionIndex: payload.currentQuestionIndex,
      answeredCount: payload.answeredCount,
      focusState: payload.focusState,
      timeLeftSeconds: payload.timeLeftSeconds,
      totalQuestions: payload.totalQuestions,
      kioskLocked: payload.kioskLocked,
      receivedAt: Date.now(),
    });
  });

  socket.on(EVENTS.SEATING_UPDATED, () => {
    exam().markSeatingUpdated();
  });

  // ── Proctor / CCTV alerts ───────────────────────────────
  socket.on(EVENTS.PROCTOR_ALERT, (payload: {
    examId: string;
    sessionId: string;
    alertType: string;
    message: string;
    timestamp: string;
  }) => {
    exam().pushProctorAlert({
      id: `${payload.sessionId}-${payload.timestamp}-${payload.alertType}`,
      examId: payload.examId,
      sessionId: payload.sessionId,
      alertType: payload.alertType,
      message: payload.message,
      timestamp: payload.timestamp,
    });
  });

  socket.on(EVENTS.CCTV_ALERT, (payload: {
    systemNo: string;
    violationType: string;
    confidence: number;
    message: string;
    timestamp: string;
  }) => {
    exam().pushProctorAlert({
      id: `cctv-${payload.systemNo}-${payload.timestamp}`,
      examId: exam().activeExam?.id ?? "",
      sessionId: "",
      alertType: "CCTV_ALERT",
      message: payload.message,
      timestamp: payload.timestamp,
    });
  });

  // ── CCTV feed + engine health ───────────────────────────
  socket.on(EVENTS.CCTV_LIVE_FRAME, ({ frameBase64 }: { frameBase64: string }) => {
    exam().setCctvFrame(frameBase64);
  });

  socket.on(EVENTS.CCTV_SERVICE_STATUS, ({ connected, cameraSource, fps }: {
    connected: boolean; cameraSource: string; fps: number;
  }) => {
    exam().setCctvConnected(connected);
    exam().setCctvStatus({ cameraSource, fps });
  });

  // ── Exam status ─────────────────────────────────────────
  socket.on(EVENTS.EXAM_STATUS, (payload: { examId: string; status: string }) => {
    const active = exam().activeExam;
    if (active && active.id === payload.examId) {
      exam().setActiveExam({ ...active, status: payload.status as StudentSession["status"] as never });
    }
  });

  socket.on(EVENTS.EXAM_STATUS_CHANGED, ({ status }: { status: string }) => {
    const active = exam().activeExam;
    if (active) exam().setActiveExam({ ...active, status: status as never });
  });

  // ── MCQ generation ──────────────────────────────────────
  socket.on(EVENTS.MCQ_GENERATION_PROGRESS, (payload: any) => {
    exam().setMcqGenProgress(payload);
  });

  socket.on(EVENTS.MCQ_GENERATION_COMPLETE, (payload: any) => {
    exam().setMcqGenProgress(null);
    exam().setGeneratedQuestions(payload.questions);
  });
}

export function getTeacherSocket(): Socket | null {
  const { token, serverUrl } = useAuthStore.getState();
  if (!token || !serverUrl) return null;

  if (_socket && _serverUrl === serverUrl && _token === token) return _socket;

  _socket?.disconnect();

  _socket = io(serverUrl, {
    transports: ["websocket"],
    reconnection: true,
    reconnectionDelay: 2000,
  });

  _serverUrl = serverUrl;
  _token = token;
  wireEvents(_socket);

  // Authenticate immediately
  _socket.on("connect", () => {
    _socket!.emit(EVENTS.AUTH_TEACHER_JOIN, { token }, () => {});
  });

  return _socket;
}

export function useTeacherSocket(): { socket: Socket | null; connected: boolean } {
  const socket = getTeacherSocket();
  return { socket, connected: !!socket?.connected };
}
