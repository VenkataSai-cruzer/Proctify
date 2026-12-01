// ============================================================
// SecureAssess Teacher Desktop — Live NOC Monitor
// Real-time system grid + CCTV PiP + violation feed + controls
// Fully Socket.IO driven: no manual refreshes anywhere.
// ============================================================

import { useEffect, useMemo, useRef } from "react";
import { useParams, useNavigate } from "react-router-dom";
import { Button } from "../components/ui/Button";
import { SessionCard } from "../components/exam/SessionCard";
import { SessionDrawer } from "../components/exam/SessionDrawer";
import { CctvPip } from "../components/exam/CctvPip";
import { ViolationFeed } from "../components/exam/ViolationFeed";
import { WebTestBadge } from "../components/exam/WebTestBadge";
import { useExamStore } from "../store/examStore";
import { useAuthStore } from "../store/authStore";
import { useTeacherSocket } from "../hooks/useTeacherSocket";
import { EVENTS } from "@secureassess/shared";
import { cn } from "../lib/utils";
import toast from "react-hot-toast";

// ── Alert sound (no asset needed) ─────────────────────────────

function beep() {
  try {
    const Ctx = window.AudioContext ?? (window as any).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.0001, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.15, ctx.currentTime + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.25);
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.26);
    setTimeout(() => void ctx.close(), 400);
  } catch {
    /* audio unavailable — silent fallback */
  }
}

// ── Live status strip ─────────────────────────────────────────

function LiveStrip() {
  const connected   = useExamStore((s) => s.socketConnected);
  const lobby       = useExamStore((s) => s.lobbyStats);
  const beats       = useExamStore((s) => s.beats);
  const sessions    = useExamStore((s) => s.sessions);
  const activeExam  = useExamStore((s) => s.activeExam);
  const soundOn     = useExamStore((s) => s.alertSoundEnabled);
  const toggleSound = useExamStore((s) => s.toggleAlertSound);

  // Synchronized server countdown: lowest time-left across active sessions
  const timeLeft = useMemo(() => {
    const active = sessions.filter((s) => s.status === "ACTIVE");
    if (active.length === 0) return null;
    const values = active
      .map((s) => beats[s.id]?.timeLeftSeconds)
      .filter((v): v is number => typeof v === "number");
    return values.length ? Math.min(...values) : null;
  }, [sessions, beats]);

  const fmt = (sec: number) => {
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const pad = (n: number) => String(n).padStart(2, "0");
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  };

  const critical = timeLeft !== null && timeLeft <= 300;

  return (
    <div className="flex items-center gap-3">
      {/* Pulsing LIVE indicator */}
      <div className={cn(
        "flex items-center gap-1.5 px-2 py-1 rounded-md border",
        connected
          ? "bg-emerald-500/10 border-emerald-500/30"
          : "bg-red-500/10 border-red-500/30"
      )}>
        <span className="relative flex h-2 w-2">
          {connected && (
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
          )}
          <span className={cn(
            "relative inline-flex rounded-full h-2 w-2",
            connected ? "bg-emerald-500" : "bg-red-500"
          )} />
        </span>
        <span className={cn(
          "text-[10px] font-bold tracking-wider",
          connected ? "text-emerald-400" : "text-red-400"
        )}>
          {connected ? "LIVE" : "OFFLINE"}
        </span>
      </div>

      {/* Exam status */}
      {activeExam && (
        <span className="text-[10px] font-mono text-slate-500">
          {activeExam.status}
        </span>
      )}

      {/* Lobby counts */}
      {lobby && (
        <span className="text-[10px] text-slate-500 tabular-nums">
          <span className="text-emerald-400 font-semibold">{lobby.connectedStudentCount}</span>
          <span className="text-slate-600">/{lobby.totalCount} connected</span>
        </span>
      )}

      {/* Synced countdown */}
      {timeLeft !== null && (
        <span className={cn(
          "text-xs font-mono font-bold tabular-nums px-2 py-0.5 rounded",
          critical ? "bg-red-500/15 text-red-400 animate-pulse" : "bg-[#111827] text-cobalt-300"
        )}>
          ⏱ {fmt(timeLeft)}
        </span>
      )}

      {/* Alert sound toggle */}
      <button
        onClick={toggleSound}
        title={soundOn ? "Mute alert sound" : "Enable alert sound"}
        className={cn(
          "text-[10px] px-2 py-1 rounded-md border transition-colors",
          soundOn
            ? "border-cobalt-500/40 bg-cobalt-500/10 text-cobalt-300"
            : "border-[#1F2937] text-slate-500 hover:text-slate-300"
        )}
      >
        {soundOn ? "🔔 Sound On" : "🔕 Muted"}
      </button>
    </div>
  );
}

function ExamControls() {
  const { socket }  = useTeacherSocket();
  const activeExam  = useExamStore((s) => s.activeExam);
  const navigate    = useNavigate();

  const emit = (event: string, payload: object, msg: string) => {
    if (!socket || !activeExam) return;
    socket.emit(event, { examId: activeExam.id, ...payload }, (resp: any) => {
      if (resp.success) toast.success(msg);
      else toast.error(resp.error ?? "Failed");
    });
  };

  return (
    <div className="flex items-center gap-2">
      <Button size="xs" variant="primary"
        onClick={() => emit(EVENTS.TEACHER_START_EXAM, {}, "Exam started for all students")}>
        ▶ Start All
      </Button>
      <Button size="xs" variant="warning"
        onClick={() => emit(EVENTS.TEACHER_PAUSE_EXAM, {}, "Exam paused")}>
        ⏸ Pause
      </Button>
      <Button size="xs" variant="success"
        onClick={() => emit(EVENTS.TEACHER_RESUME_EXAM, {}, "Exam resumed")}>
        ▶ Resume
      </Button>
      <Button size="xs" variant="secondary"
        onClick={() => navigate(`/projector`)}>
        📺 Projector
      </Button>
      <WebTestBadge compact />
    </div>
  );
}

function StatsBar() {
  const sessions = useExamStore((s) => s.sessions);

  const stats = {
    total:        sessions.length,
    active:       sessions.filter((s) => s.status === "ACTIVE").length,
    submitted:    sessions.filter((s) => s.status === "SUBMITTED").length,
    flagged:      sessions.filter((s) => s.violationCount > 0 && s.status !== "DISQUALIFIED").length,
    disqualified: sessions.filter((s) => s.status === "DISQUALIFIED").length,
    avgScore:     sessions.length
      ? Math.round(sessions.reduce((acc, s) => acc + s.currentScore, 0) / sessions.length)
      : 0,
  };

  return (
    <div className="flex items-center gap-4 px-5 py-2 border-b border-[#1F2937] flex-shrink-0 overflow-x-auto">
      {[
        { label: "Students", value: stats.total, color: "text-white" },
        { label: "Active", value: stats.active, color: "text-emerald-400" },
        { label: "Submitted", value: stats.submitted, color: "text-cobalt-400" },
        { label: "Flagged", value: stats.flagged, color: "text-amber-400" },
        { label: "Disqualified", value: stats.disqualified, color: "text-red-400" },
        { label: "Avg Score", value: `${stats.avgScore} pts`, color: "text-slate-300" },
      ].map((s) => (
        <div key={s.label} className="flex items-center gap-1.5 flex-shrink-0">
          <span className="text-xs text-slate-500">{s.label}</span>
          <span className={cn("text-sm font-bold tabular-nums", s.color)}>{s.value}</span>
        </div>
      ))}
    </div>
  );
}

export default function LiveMonitorPage() {
  const { id = "" } = useParams();
  const { socket }  = useTeacherSocket();
  const sessions    = useExamStore((s) => s.sessions);
  const setSessions = useExamStore((s) => s.setSessions);
  const selectedId  = useExamStore((s) => s.selectedSessionId);
  const setSelected = useExamStore((s) => s.setSelectedSession);
  const alerts      = useExamStore((s) => s.proctorAlerts);
  const soundOn     = useExamStore((s) => s.alertSoundEnabled);

  // Join this exam's room. Without it the socket never receives
  // lobby:updated / student:heartbeat / seating:updated / proctor:alert.
  const token = useAuthStore((s) => s.token);
  useEffect(() => {
    if (!socket || !id || !token) return;
    socket.emit(EVENTS.AUTH_TEACHER_JOIN, { token, examId: id }, () => {});
  }, [socket, id, token]);

  // Request initial grid on mount
  useEffect(() => {
    if (!socket || !id) return;
    socket.emit(EVENTS.TEACHER_REQUEST_GRID, { examId: id }, (resp: any) => {
      if (resp.success) setSessions(resp.data.sessions);
    });
  }, [id, socket, setSessions]);

  // Poll leaderboard every 15s for projector (server also pushes on demand)
  useEffect(() => {
    if (!socket || !id) return;
    const pollLeaderboard = () => {
      socket.emit(EVENTS.TEACHER_REQUEST_LEADERBOARD, { examId: id }, () => {});
    };
    pollLeaderboard();
    const t = setInterval(pollLeaderboard, 15_000);
    return () => clearInterval(t);
  }, [id, socket]);

  // ── Instant alert toast + optional sound ────────────────
  const lastAlertId = useRef<string | null>(null);
  useEffect(() => {
    const latest = alerts[0];
    if (!latest || latest.id === lastAlertId.current) return;
    lastAlertId.current = latest.id;

    toast.error(`${latest.alertType.replace(/_/g, " ")} · ${latest.message}`, {
      duration: 4000,
      icon: "⚠️",
    });
    if (soundOn) beep();
  }, [alerts, soundOn]);

  // ── Re-request the grid whenever seating changes ────────
  const seatingAt = useExamStore((s) => s.lastSeatingUpdateAt);
  useEffect(() => {
    if (!socket || !id || !seatingAt) return;
    socket.emit(EVENTS.TEACHER_REQUEST_GRID, { examId: id }, (resp: any) => {
      if (resp.success) setSessions(resp.data.sessions);
    });
  }, [seatingAt, id, socket, setSessions]);

  const sortedSessions = [...sessions].sort((a, b) => {
    if (a.status === "ACTIVE" && b.status !== "ACTIVE") return -1;
    if (b.status === "ACTIVE" && a.status !== "ACTIVE") return 1;
    return a.systemNo.localeCompare(b.systemNo);
  });

  return (
    <div className="flex h-screen overflow-hidden bg-[#0B1120] text-white">
      {/* Main content */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        {/* Top bar */}
        <div className="flex-shrink-0 h-12 border-b border-[#1F2937] flex items-center justify-between px-5 gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <p className="text-sm font-semibold text-white flex-shrink-0">Live Monitor</p>
            <LiveStrip />
          </div>
          <ExamControls />
        </div>

        <StatsBar />

        {/* Grid + right panel */}
        <div className="flex-1 flex overflow-hidden">
          {/* System grid */}
          <div className="flex-1 overflow-y-auto p-4">
            {sessions.length === 0 ? (
              <div className="flex flex-col items-center justify-center h-full gap-3 text-center">
                <div className="w-14 h-14 rounded-2xl bg-[#1F2937] flex items-center justify-center">
                  <span className="text-2xl">🖥</span>
                </div>
                <p className="text-slate-500 text-sm">Waiting for students to log in…</p>
                <p className="text-slate-600 text-xs">Make sure the exam lobby is open and students can reach the server.</p>
              </div>
            ) : (
              <div className="grid gap-3"
                style={{ gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))" }}>
                {sortedSessions.map((session) => (
                  <SessionCard
                    key={session.id}
                    session={session}
                    onClick={() => setSelected(selectedId === session.id ? null : session.id)}
                  />
                ))}
              </div>
            )}
          </div>

          {/* Right sidebar: CCTV PiP + violation feed */}
          <div className="w-64 flex-shrink-0 border-l border-[#1F2937] flex flex-col overflow-hidden">
            <div className="p-3 border-b border-[#1F2937]">
              <CctvPip />
            </div>
            <div className="flex-1 overflow-hidden">
              <ViolationFeed />
            </div>
          </div>
        </div>
      </div>

      {/* Session detail drawer */}
      <SessionDrawer />
    </div>
  );
}
