// ============================================================
// SecureAssess Teacher Desktop — Exam & Dashboard Store
// ============================================================

import { create } from "zustand";
import type {
  Exam, StudentSession, ViolationEvent, LeaderboardEntry, MCQQuestion,
} from "@secureassess/shared";

interface McqGenProgress {
  examId: string;
  generated: number;
  target: number;
  currentTopic?: string;
  stage: "EXTRACTING" | "GENERATING" | "DEDUPLICATING" | "COMPLETE" | "ERROR";
  error?: string;
}

// ── Realtime payloads ───────────────────────────────────

export interface LobbyStats {
  examId: string;
  activeCount: number;
  totalCount: number;
  connectedStudentCount: number;
}

export interface SessionBeat {
  sessionId: string;
  currentQuestionIndex: number;
  answeredCount: number;
  focusState: boolean;
  timeLeftSeconds: number;
  totalQuestions?: number;
  kioskLocked?: boolean;
  receivedAt: number;
}

export interface ProctorAlert {
  id: string;
  examId: string;
  sessionId: string;
  alertType: string;
  message: string;
  timestamp: string;
}

interface ExamStore {
  // ── Active exam ───────────────────────────────────────
  activeExam: Exam | null;
  exams: Exam[];

  // ── Realtime (Socket.IO) ──────────────────────────────
  socketConnected: boolean;
  lobbyStats: LobbyStats | null;
  beats: Record<string, SessionBeat>;
  proctorAlerts: ProctorAlert[];
  alertSoundEnabled: boolean;
  lastSeatingUpdateAt: number | null;

  // ── Live dashboard ────────────────────────────────────
  sessions: StudentSession[];
  violations: ViolationEvent[];
  leaderboard: LeaderboardEntry[];
  selectedSessionId: string | null;

  // ── CCTV ─────────────────────────────────────────────
  cctvConnected: boolean;
  cctvFrame: string | null;
  cctvPipVisible: boolean;
  cctvCameraSource: string;
  cctvFps: number;
  cctvLastFrameAt: number | null;

  // ── MCQ generation ────────────────────────────────────
  mcqGenProgress: McqGenProgress | null;
  generatedQuestions: MCQQuestion[];

  // ── Actions ───────────────────────────────────────────
  setActiveExam: (exam: Exam | null) => void;
  setExams: (exams: Exam[]) => void;
  // ── Realtime actions ──────────────────────────────────
  setSocketConnected: (connected: boolean) => void;
  setLobbyStats: (stats: LobbyStats | null) => void;
  setBeat: (beat: SessionBeat) => void;
  pushProctorAlert: (alert: ProctorAlert) => void;
  clearProctorAlerts: () => void;
  toggleAlertSound: () => void;
  markSeatingUpdated: () => void;
  upsertSession: (session: StudentSession) => void;
  setSessions: (sessions: StudentSession[]) => void;
  addViolation: (v: ViolationEvent) => void;
  forgivenViolation: (id: string) => void;
  setLeaderboard: (entries: LeaderboardEntry[]) => void;
  setSelectedSession: (id: string | null) => void;
  setCctvConnected: (connected: boolean) => void;
  setCctvFrame: (frame: string) => void;
  setCctvStatus: (info: { cameraSource?: string; fps?: number }) => void;
  toggleCctvPip: () => void;
  setMcqGenProgress: (p: McqGenProgress | null) => void;
  setGeneratedQuestions: (qs: MCQQuestion[]) => void;
  clearGeneratedQuestions: () => void;
  reset: () => void;
}

export const useExamStore = create<ExamStore>((set) => ({
  activeExam: null,
  exams: [],
  sessions: [],
  violations: [],
  leaderboard: [],
  selectedSessionId: null,
  cctvConnected: false,
  cctvFrame: null,
  cctvPipVisible: true,
  cctvCameraSource: "",
  cctvFps: 0,
  cctvLastFrameAt: null,
  mcqGenProgress: null,
  generatedQuestions: [],

  socketConnected: false,
  lobbyStats: null,
  beats: {},
  proctorAlerts: [],
  alertSoundEnabled: true,
  lastSeatingUpdateAt: null,

  setActiveExam: (exam) => set({ activeExam: exam }),
  setExams: (exams) => set({ exams }),

  setSocketConnected: (socketConnected) => set({ socketConnected }),
  setLobbyStats: (lobbyStats) => set({ lobbyStats }),

  setBeat: (beat) =>
    set((state) => ({
      beats: { ...state.beats, [beat.sessionId]: { ...beat, receivedAt: Date.now() } },
    })),

  pushProctorAlert: (alert) =>
    set((state) => ({ proctorAlerts: [alert, ...state.proctorAlerts].slice(0, 50) })),

  clearProctorAlerts: () => set({ proctorAlerts: [] }),

  toggleAlertSound: () => set((s) => ({ alertSoundEnabled: !s.alertSoundEnabled })),

  markSeatingUpdated: () => set({ lastSeatingUpdateAt: Date.now() }),

  upsertSession: (session) =>
    set((state) => {
      const idx = state.sessions.findIndex((s) => s.id === session.id);
      if (idx === -1) return { sessions: [...state.sessions, session] };
      const updated = [...state.sessions];
      updated[idx] = session;
      return { sessions: updated };
    }),

  setSessions: (sessions) => set({ sessions }),

  addViolation: (v) =>
    set((state) => ({ violations: [v, ...state.violations].slice(0, 1000) })),

  forgivenViolation: (id) =>
    set((state) => ({
      violations: state.violations.map((v) =>
        v.id === id ? { ...v, forgiven: true } : v
      ),
    })),

  setLeaderboard: (leaderboard) => set({ leaderboard }),
  setSelectedSession: (selectedSessionId) => set({ selectedSessionId }),
  setCctvConnected: (cctvConnected) => set({ cctvConnected }),
  setCctvFrame: (cctvFrame) => set({ cctvFrame, cctvLastFrameAt: Date.now() }),
  setCctvStatus: ({ cameraSource, fps }) =>
    set((s) => ({
      cctvCameraSource: cameraSource ?? s.cctvCameraSource,
      cctvFps: fps ?? s.cctvFps,
    })),
  toggleCctvPip: () => set((s) => ({ cctvPipVisible: !s.cctvPipVisible })),
  setMcqGenProgress: (mcqGenProgress) => set({ mcqGenProgress }),
  setGeneratedQuestions: (generatedQuestions) => set({ generatedQuestions }),
  clearGeneratedQuestions: () => set({ generatedQuestions: [] }),
  reset: () => set({
    activeExam: null, sessions: [], violations: [], leaderboard: [],
    cctvFrame: null, cctvConnected: false, mcqGenProgress: null, generatedQuestions: [],
    lobbyStats: null, beats: {}, proctorAlerts: [], lastSeatingUpdateAt: null,
    cctvCameraSource: "", cctvFps: 0, cctvLastFrameAt: null,
  }),
}));
