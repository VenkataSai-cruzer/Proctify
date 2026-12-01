// ============================================================
// Proctify Server — Built-in Student Web Client (GET /test)
// ============================================================
// A complete, self-contained HTML/JS client served from the server bundle so a
// Smart TV or laptop browser on the LAN can join the live lobby without any
// installed app:
//
//   GET /test                          the client
//   GET /api/public/open-exam          currently open exam (no auth)
//   GET /api/test/config               client bootstrap (exam + lab info)
//   GET /api/test/info                 LAN URLs for the teacher badge
//   GET /api/test/seating?examId=&registerNumber=
//   GET /api/test/result?sessionId=    published score + certificate
//
// Socket.IO is loaded from the server's own client build (/socket.io/...),
// so the page needs no CDN and works on an isolated exam LAN.
// ============================================================

import { Router } from "express";
import os from "os";
import { prisma } from "../utils/prismaClient";
import { logger } from "../utils/logger";
import { listBackups } from "../services/backupService";

export const testClientRouter = Router();

const APP_VERSION = process.env.APP_VERSION ?? "1.3.0";

// ── LAN address helpers ───────────────────────────────────────

function lanAddresses(): string[] {
  const found: string[] = [];
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family !== "IPv4" || address.internal) continue;
      found.push(address.address);
    }
  }
  // Prefer private ranges in the order labs normally use them.
  const rank = (ip: string): number =>
    ip.startsWith("192.168.") ? 0 : ip.startsWith("10.") ? 1 : ip.startsWith("172.") ? 2 : 3;
  return found.sort((a, b) => rank(a) - rank(b));
}

function requestPort(fallback: number): number {
  const envPort = Number(process.env.PORT);
  if (Number.isFinite(envPort) && envPort > 0) return envPort;
  return fallback;
}

// ── Open exam helper ──────────────────────────────────────────

export interface OpenExamSummary {
  id: string;
  title: string;
  subject: string;
  status: string;
  durationMinutes: number;
  strictSeatBinding: boolean;
  lockdownMode: string;
  disqualifyThreshold: number;
  questionCount: number;
}

async function findOpenExam(): Promise<OpenExamSummary | null> {
  const exam = await prisma.exam.findFirst({
    where: { status: { in: ["PUBLISHED", "ACTIVE", "PAUSED"] } },
    orderBy: { updatedAt: "desc" },
    include: { _count: { select: { questions: true } } },
  });
  if (!exam) return null;
  return {
    id: exam.id,
    title: exam.title,
    subject: exam.subject,
    status: exam.status,
    durationMinutes: exam.durationMinutes,
    strictSeatBinding: exam.strictSeatBinding,
    lockdownMode: exam.lockdownMode,
    disqualifyThreshold: exam.disqualifyThreshold,
    questionCount: exam._count.questions,
  };
}

// ── Routes ────────────────────────────────────────────────────

testClientRouter.get("/api/public/open-exam", async (_req, res) => {
  try {
    res.json({ exam: await findOpenExam(), timestamp: new Date().toISOString() });
  } catch (error) {
    res.status(500).json({ error: (error as Error).message });
  }
});

testClientRouter.get("/api/test/info", (req, res) => {
  const port = requestPort(req.socket.localPort ?? 3000);
  const addresses = lanAddresses();
  const primary = addresses[0];
  res.json({
    port,
    host: primary ?? "127.0.0.1",
    lanUrl: `http://${primary ?? "127.0.0.1"}:${port}/test`,
    localUrl: `http://127.0.0.1:${port}/test`,
    urls: addresses.map((ip) => `http://${ip}:${port}/test`),
    version: APP_VERSION,
    labName: process.env.LAB_NAME ?? "Proctify Lab",
  });
});

testClientRouter.get("/api/test/config", async (_req, res) => {
  try {
    const exam = await findOpenExam();
    const studentCount = exam
      ? await prisma.rosterEntry.count({ where: { examId: exam.id } })
      : 0;
    res.json({
      webTest: true,
      version: APP_VERSION,
      labName: process.env.LAB_NAME ?? "Proctify Lab",
      serverTime: new Date().toISOString(),
      exam,
      rosterSize: studentCount,
      backups: listBackups().length,
    });
  } catch (error) {
    res.status(500).json({ error: (error as Error).message });
  }
});

testClientRouter.get("/api/test/seating", async (req, res) => {
  const examId = String(req.query.examId ?? "");
  const registerNumber = String(req.query.registerNumber ?? "").toUpperCase();
  if (!examId || !registerNumber) {
    res.status(400).json({ error: "examId and registerNumber are required" });
    return;
  }

  const roster = await prisma.rosterEntry.findUnique({
    where: { examId_registerNumber: { examId, registerNumber } },
    include: { seatAllocation: true },
  });

  res.json({
    seat: roster?.seatAllocation
      ? { systemNo: roster.seatAllocation.systemNo, id: roster.seatAllocation.id }
      : null,
    fullName: roster?.fullName ?? null,
  });
});

testClientRouter.get("/api/test/result", async (req, res) => {
  const sessionId = String(req.query.sessionId ?? "");
  if (!sessionId) {
    res.status(400).json({ error: "sessionId is required" });
    return;
  }

  const session = await prisma.studentSession.findUnique({
    where: { id: sessionId },
    include: { exam: true, roster: true },
  });
  if (!session) {
    res.status(404).json({ error: "Session not found" });
    return;
  }

  const certificate = await prisma.certificate.findUnique({ where: { sessionId } });
  const published =
    session.exam.status === "COMPLETED" && !["ACTIVE", "WAITING", "PAUSED"].includes(session.status);

  const totalPossible = await prisma.mCQQuestion.aggregate({
    where: { examId: session.examId },
    _sum: { points: true },
  });
  const maxScore = totalPossible._sum.points ?? 100;

  res.json({
    sessionId,
    published,
    status: session.status,
    examStatus: session.exam.status,
    studentName: session.roster.fullName,
    registerNumber: session.roster.registerNumber,
    score: published ? session.finalScore ?? session.currentScore : undefined,
    totalPossible: maxScore,
    accuracyPct: published
      ? Math.round(((session.finalScore ?? session.currentScore) / Math.max(1, maxScore)) * 100)
      : undefined,
    violationCount: session.violationCount,
    violationDeduction: published ? session.violationDeduction : undefined,
    highestTierReached: published ? session.highestTierReached : undefined,
    certificate:
      published && certificate
        ? {
            verificationHash: certificate.verificationHash,
            status: certificate.status,
            issuedAt: certificate.issuedAt,
            pdfUrl: `/exports/certificate-${certificate.verificationHash}.pdf`,
            jsonUrl: `/exports/certificate-${certificate.verificationHash}.json`,
          }
        : null,
    message: published
      ? "Results published."
      : "Awaiting your teacher to publish results for this exam.",
  });
});

// ── The page ──────────────────────────────────────────────────

testClientRouter.get("/test", (_req, res) => {
  logger.info("Student web test client served");
  res.type("html").send(WEB_CLIENT_HTML.replace(/__VERSION__/g, APP_VERSION));
});

const WEB_CLIENT_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Proctify — Student Web Client</title>
<style>
  :root {
    --bg: #0b1120; --panel: #111a2e; --panel2: #16213a; --line: #26324b;
    --text: #e8eefc; --muted: #8b9bb8; --brand: #3b82f6; --ok: #22c55e;
    --warn: #f59e0b; --bad: #ef4444;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; }
  body {
    background: radial-gradient(1200px 600px at 50% -10%, #17233d 0%, var(--bg) 55%);
    color: var(--text); font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    display: flex; flex-direction: column; min-height: 100%;
  }
  header {
    display: flex; align-items: center; justify-content: space-between; gap: 16px;
    padding: 14px 22px; border-bottom: 1px solid var(--line); background: rgba(10,16,30,.7);
    position: sticky; top: 0; z-index: 5; backdrop-filter: blur(6px);
  }
  .brand { display: flex; align-items: center; gap: 10px; font-weight: 800; letter-spacing: .4px; }
  .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--warn); }
  .dot.on { background: var(--ok); box-shadow: 0 0 12px var(--ok); }
  .dot.off { background: var(--bad); }
  .headRight { display: flex; align-items: center; gap: 14px; color: var(--muted); font-size: 13px; }
  .pill {
    border: 1px solid var(--line); background: var(--panel); border-radius: 999px;
    padding: 4px 12px; font-size: 12px; color: var(--text);
  }
  main { flex: 1; width: 100%; max-width: 900px; margin: 0 auto; padding: 26px 20px 60px; }
  h1 { font-size: 26px; margin: 0 0 6px; }
  h2 { font-size: 20px; margin: 0 0 14px; }
  p { line-height: 1.55; }
  .muted { color: var(--muted); }
  .card {
    background: linear-gradient(180deg, var(--panel) 0%, var(--panel2) 100%);
    border: 1px solid var(--line); border-radius: 18px; padding: 22px;
    box-shadow: 0 18px 50px rgba(0,0,0,.35);
  }
  .stack { display: grid; gap: 14px; }
  .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
  label { display: block; font-size: 12px; color: var(--muted); margin-bottom: 6px; text-transform: uppercase; letter-spacing: .8px; }
  input, select {
    width: 100%; padding: 13px 14px; border-radius: 12px; border: 1px solid var(--line);
    background: #0d1526; color: var(--text); font-size: 16px; outline: none;
  }
  input:focus, select:focus { border-color: var(--brand); box-shadow: 0 0 0 3px rgba(59,130,246,.18); }
  button {
    border: 0; border-radius: 12px; padding: 14px 18px; font-size: 15px; font-weight: 700;
    cursor: pointer; color: #fff; background: var(--brand); transition: filter .15s, transform .05s;
  }
  button:hover { filter: brightness(1.08); }
  button:active { transform: translateY(1px); }
  button:disabled { opacity: .45; cursor: not-allowed; }
  button.ghost { background: transparent; border: 1px solid var(--line); color: var(--text); }
  button.warn { background: var(--warn); color: #1b1300; }
  button.bad { background: var(--bad); }
  button.ok { background: var(--ok); color: #04210f; }
  button.opt {
    width: 100%; text-align: left; display: flex; gap: 12px; align-items: center;
    background: #0f1a2e; border: 1.5px solid var(--line); color: var(--text); font-weight: 600;
    padding: 16px; font-size: 16px; line-height: 1.4;
  }
  button.opt .key {
    flex: 0 0 32px; height: 32px; border-radius: 9px; background: #1d2b46;
    display: flex; align-items: center; justify-content: center; font-weight: 800; color: #9fb6dd;
  }
  button.opt.sel { border-color: var(--brand); background: rgba(59,130,246,.14); }
  button.opt.sel .key { background: var(--brand); color: #fff; }
  .row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .between { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .bar { height: 8px; border-radius: 999px; background: #1b2740; overflow: hidden; }
  .bar > span { display: block; height: 100%; background: linear-gradient(90deg, #3b82f6, #22d3ee); width: 0%; transition: width .4s; }
  #banner {
    position: fixed; inset: 0 0 auto 0; z-index: 40; padding: 16px 22px; font-weight: 700;
    display: none; align-items: center; gap: 12px; background: var(--warn); color: #1a1200;
  }
  #banner.show { display: flex; }
  #lock {
    position: fixed; inset: 0; z-index: 30; display: none; align-items: center; justify-content: center;
    background: rgba(6,10,20,.72); backdrop-filter: blur(4px); padding: 24px;
  }
  #lock.show { display: flex; }
  #toast {
    position: fixed; right: 18px; bottom: 18px; display: grid; gap: 8px; z-index: 50; max-width: 340px;
  }
  .toast {
    background: #0f1a2e; border: 1px solid var(--line); border-left: 4px solid var(--brand);
    border-radius: 10px; padding: 11px 14px; font-size: 13px; animation: in .18s ease-out;
  }
  .toast.warn { border-left-color: var(--warn); }
  .toast.bad { border-left-color: var(--bad); }
  .toast.ok { border-left-color: var(--ok); }
  @keyframes in { from { opacity: 0; transform: translateY(6px); } }
  .hidden { display: none !important; }
  .kv { display: grid; grid-template-columns: auto 1fr; gap: 8px 18px; font-size: 14px; }
  .kv div:nth-child(odd) { color: var(--muted); }
  .score { font-size: 54px; font-weight: 800; letter-spacing: -1px; }
  .big { font-size: 18px; }
  .timer { font-variant-numeric: tabular-nums; font-weight: 800; font-size: 20px; }
  .timer.crit { color: var(--bad); animation: pulse 1s infinite alternate; }
  @keyframes pulse { to { opacity: .55; } }
  footer { border-top: 1px solid var(--line); padding: 10px 22px; color: var(--muted); font-size: 12px; display: flex; justify-content: space-between; }
  @media (max-width: 620px) { .grid2 { grid-template-columns: 1fr; } h1 { font-size: 22px; } }
</style>
</head>
<body>
<header>
  <div class="brand"><span class="dot" id="connDot"></span> Proctify <span class="muted" style="font-weight:400">· Student Web Client</span></div>
  <div class="headRight">
    <span class="pill" id="seatPill">No seat</span>
    <span id="examLabel" class="muted">No exam open</span>
    <span class="muted" id="verLabel">v__VERSION__</span>
  </div>
</header>

<div id="banner"><span>⚠️</span><span id="bannerText"></span></div>

<main>
  <!-- JOIN -->
  <section id="joinView">
    <div class="card stack">
      <div>
        <h1>Join the exam lobby</h1>
        <p class="muted" id="joinHint">Connecting to the Proctify server…</p>
      </div>
      <div class="grid2">
        <div><label for="fName">Full name</label><input id="fName" autocomplete="off" placeholder="Your full name" /></div>
        <div><label for="fReg">Register number</label><input id="fReg" autocomplete="off" placeholder="21A91A0501" /></div>
      </div>
      <div><label for="fYear">Year</label>
        <select id="fYear">
          <option>I Year</option><option>II Year</option><option>III Year</option><option>IV Year</option>
        </select>
      </div>
      <button id="joinBtn">Enter exam lobby</button>
      <p class="muted" style="font-size:13px;margin:0">
        This page is served by your teacher's Proctify server on the local network.
        No installation is required — open it on a Smart TV or laptop browser.
      </p>
    </div>
  </section>

  <!-- LOBBY -->
  <section id="lobbyView" class="hidden">
    <div class="card stack">
      <div class="between">
        <div>
          <h1>You're in the lobby</h1>
          <p class="muted" style="margin:0">Waiting for your teacher to start the exam…</p>
        </div>
        <span class="pill" id="lobbySeat">Seat: —</span>
      </div>
      <div class="kv" id="lobbyInfo"></div>
      <div class="bar"><span id="lobbyBar" style="width:100%"></span></div>
      <div class="row">
        <button class="ghost" id="lobbyViolationBtn">Simulate Violation</button>
        <span class="muted" style="font-size:12px">Records a real anti-cheat event with your teacher.</span>
      </div>
    </div>
  </section>

  <!-- EXAM -->
  <section id="examView" class="hidden">
    <div class="card stack">
      <div class="between">
        <div class="row">
          <span class="pill" id="qCounter">Q1</span>
          <span class="pill" id="diffPill">EASY</span>
          <span class="pill" id="ptsPill">0 pts</span>
        </div>
        <div class="row">
          <span class="timer" id="timerLabel">--:--</span>
          <span class="pill" id="seatPill2">Seat: —</span>
        </div>
      </div>
      <div class="bar"><span id="examBar"></span></div>
      <h2 id="qText" style="font-size:22px;line-height:1.45;margin:4px 0 0"></h2>
      <div class="stack" id="optWrap"></div>
      <div class="row">
        <button id="answerBtn" disabled>Confirm answer</button>
        <button class="warn" id="examViolationBtn">Simulate Violation</button>
        <button class="ghost" id="submitBtn">Submit exam</button>
      </div>
      <p class="muted" id="beatLine" style="font-size:12px;margin:0"></p>
    </div>
  </section>

  <!-- DONE / RESULTS -->
  <section id="doneView" class="hidden">
    <div class="card stack">
      <div class="between">
        <h1 id="doneTitle">Exam submitted</h1>
        <span class="pill" id="doneStatus">—</span>
      </div>
      <p class="muted" id="doneMsg" style="margin:0">Your answers have been recorded. Results appear once your teacher publishes them.</p>
      <div id="resultBox" class="hidden stack">
        <div class="between">
          <div>
            <div class="muted" style="font-size:12px">Final score</div>
            <div class="score" id="scoreValue">0</div>
          </div>
          <div class="kv" id="scoreMeta"></div>
        </div>
        <div class="bar"><span id="scoreBar"></span></div>
        <div id="certBox" class="hidden card" style="padding:16px">
          <div class="between">
            <div>
              <strong>Certificate issued</strong>
              <p class="muted" style="margin:4px 0 0;font-size:12px" id="certHash"></p>
            </div>
            <div class="row">
              <a id="certPdf" href="#" target="_blank" rel="noreferrer"><button class="ok">Open PDF</button></a>
              <a id="certJson" href="#" target="_blank" rel="noreferrer"><button class="ghost">JSON</button></a>
            </div>
          </div>
        </div>
      </div>
      <div class="row">
        <button class="ghost" id="refreshResultBtn">Refresh results</button>
        <button class="ghost" id="restartBtn">Join another exam</button>
      </div>
    </div>
  </section>
</main>

<div id="lock"><div class="card" style="max-width:420px;text-align:center">
  <div style="font-size:38px">🔒</div>
  <h2 style="margin:10px 0 4px">Input locked</h2>
  <p class="muted" style="margin:0">Your invigilator has paused answer entry for this station. The exam timer keeps running.</p>
</div></div>

<div id="toast"></div>

<footer>
  <span>Proctify Student Web Client · v__VERSION__</span>
  <span id="footStatus">Not connected</span>
</footer>

<script src="/socket.io/socket.io.js"></script>
<script>
(function () {
  "use strict";

  var HARDWARE_TOKEN = "proctify-web-test-token";
  var SYSTEM_NO = "WEB-TEST";

  var S = {
    config: null,
    exam: null,
    socket: null,
    sessionId: null,
    question: null,
    selected: null,
    seq: 0,
    answered: 0,
    total: 0,
    submitted: false,
    locked: false,
    name: "",
    reg: "",
    seat: null,
    resultTimer: null,
    timeLeft: 0
  };

  function $(id) { return document.getElementById(id); }

  function show(view) {
    ["joinView", "lobbyView", "examView", "doneView"].forEach(function (id) {
      $(id).classList.toggle("hidden", id !== view);
    });
  }

  function toast(message, kind) {
    var el = document.createElement("div");
    el.className = "toast " + (kind || "");
    el.textContent = message;
    $("toast").appendChild(el);
    setTimeout(function () { el.remove(); }, 5200);
  }

  function setConnected(connected) {
    var dot = $("connDot");
    dot.className = "dot " + (connected ? "on" : "off");
    $("footStatus").textContent = connected ? "Connected to Proctify server" : "Disconnected";
  }

  function setSeat(seat) {
    S.seat = seat;
    var label = seat ? "Seat: " + seat : "No seat assigned";
    $("seatPill").textContent = label;
    $("seatPill2").textContent = label;
    $("lobbySeat").textContent = label;
  }

  function setBanner(message) {
    var banner = $("banner");
    if (!message) { banner.classList.remove("show"); return; }
    $("bannerText").textContent = message;
    banner.classList.add("show");
  }

  function fmt(seconds) {
    var s = Math.max(0, Math.floor(seconds || 0));
    var m = Math.floor(s / 60);
    var r = s % 60;
    return (m < 10 ? "0" : "") + m + ":" + (r < 10 ? "0" : "") + r;
  }

  // ── Config ────────────────────────────────────────────────
  function loadConfig() {
    return fetch("/api/test/config", { cache: "no-store" })
      .then(function (res) { return res.json(); })
      .then(function (config) {
        S.config = config;
        S.exam = config.exam || null;
        $("verLabel").textContent = "v" + (config.version || "");
        if (S.exam) {
          $("examLabel").textContent = S.exam.title + " · " + S.exam.status;
          $("joinHint").textContent = S.exam.title + " (" + S.exam.subject + ") is open — " +
            S.exam.questionCount + " questions, " + S.exam.durationMinutes + " minutes.";
        } else {
          $("examLabel").textContent = "No exam open";
          $("joinHint").textContent = "No exam lobby is open right now. Ask your teacher to open it, then reload.";
        }
        return config;
      })
      .catch(function () {
        $("joinHint").textContent = "Cannot reach the Proctify server. Check the server URL.";
      });
  }

  // ── Socket ────────────────────────────────────────────────
  function connect() {
    if (S.socket) return S.socket;
    if (typeof io !== "function") {
      toast("Socket.IO client failed to load from the server", "bad");
      return null;
    }
    var socket = io({ transports: ["websocket", "polling"], reconnectionDelay: 1500 });
    S.socket = socket;

    socket.on("connect", function () {
      setConnected(true);
      if (S.sessionId) {
        socket.emit("anticheat:reconnectSync", { sessionId: S.sessionId }, function () {});
      }
    });
    socket.on("disconnect", function () { setConnected(false); });

    socket.on("exam:lobbyOpened", function (payload) {
      S.exam = S.exam || {};
      S.exam.title = payload.examTitle;
      S.exam.subject = payload.subject;
      S.exam.durationMinutes = payload.durationMinutes;
      $("examLabel").textContent = payload.examTitle + " · lobby open";
      toast("Lobby opened: " + payload.examTitle, "ok");
      renderLobbyInfo();
    });

    socket.on("exam:status", function (payload) {
      if (!S.exam) S.exam = {};
      S.exam.status = payload.status;
      $("examLabel").textContent = (S.exam.title || "Exam") + " · " + payload.status;
      if (payload.status === "ACTIVE" && S.sessionId && !S.submitted) {
        setBanner("");
        requestQuestion();
      }
      if (payload.status === "COMPLETED") {
        showResults();
      }
    });

    socket.on("exam:paused", function (payload) {
      setBanner("Exam paused by your teacher" + (payload && payload.reason ? ": " + payload.reason : ""));
    });
    socket.on("exam:resumed", function () { setBanner(""); });

    socket.on("exam:timeExtended", function (payload) {
      if (!payload.sessionId || payload.sessionId === S.sessionId) {
        S.timeLeft += (payload.additionalMinutes || 0) * 60;
        $("timerLabel").textContent = fmt(S.timeLeft);
        toast("Time extended by " + payload.additionalMinutes + " minutes", "ok");
      }
    });

    socket.on("seating:updated", function (payload) {
      toast("Seat plan updated (" + payload.allocationsChanged + " seats)", "warn");
      refreshSeat();
    });

    socket.on("lobby:updated", function (payload) {
      if (S.submitted) return;
      $("beatLine").textContent = payload.connectedStudentCount + " of " + payload.totalCount +
        " students connected · " + payload.activeCount + " active";
    });

    socket.on("session:nextQuestion", function (payload) {
      S.question = payload.question;
      S.selected = null;
      S.timeLeft = payload.timeRemainingSeconds || S.timeLeft;
      renderQuestion();
    });

    socket.on("student:heartbeat", function (payload) {
      if (payload.sessionId !== S.sessionId) return;
      S.answered = payload.answeredCount;
      S.total = payload.totalQuestions || S.total;
      S.timeLeft = payload.timeLeftSeconds;
      S.locked = !!payload.kioskLocked || S.locked;
      $("lock").classList.toggle("show", S.locked);
      updateExamChrome();
    });

    socket.on("session:warning", function (payload) {
      if (payload.sessionId !== S.sessionId) return;
      setBanner("Invigilator: " + payload.message);
      toast("Invigilator: " + payload.message, "warn");
      setTimeout(function () { setBanner(""); }, 12000);
    });

    socket.on("session:kioskLock", function (payload) {
      if (payload.sessionId !== S.sessionId) return;
      S.locked = !!payload.locked;
      $("lock").classList.toggle("show", S.locked);
      toast(payload.locked ? "Answer entry locked by invigilator" : "Answer entry unlocked", "warn");
    });

    socket.on("violation:recorded", function (payload) {
      if (payload.sessionId && payload.sessionId !== S.sessionId) return;
      setBanner(payload.warningMessage);
      toast(payload.warningMessage, "bad");
      setTimeout(function () { setBanner(""); }, 6000);
    });

    socket.on("session:submitted", function () { finish("Exam submitted"); });
    socket.on("session:forceSubmitted", function (payload) {
      finish("Exam submitted by invigilator" + (payload && payload.reason ? ": " + payload.reason : ""));
    });
    socket.on("session:disqualified", function (payload) {
      finish("Session ended: " + ((payload && payload.reason) || "integrity violations"));
      $("doneStatus").textContent = "DISQUALIFIED";
    });
    socket.on("session:seatMismatch", function (payload) {
      setSeat(payload.assignedSystemNo);
      toast(payload.message, "warn");
    });

    return socket;
  }

  // ── Join ──────────────────────────────────────────────────
  function join() {
    var name = $("fName").value.trim();
    var reg = $("fReg").value.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    var year = $("fYear").value;

    if (!S.exam || !S.exam.id) { toast("No exam lobby is open yet", "warn"); loadConfig(); return; }
    if (name.length < 2) { toast("Enter your full name", "warn"); return; }
    if (reg.length < 3) { toast("Enter your register number", "warn"); return; }

    S.name = name;
    S.reg = reg;

    var socket = connect();
    if (!socket) return;

    var doLogin = function () {
      $("joinBtn").disabled = true;
      socket.emit("student:login", {
        examId: S.exam.id,
        fullName: name,
        registerNumber: reg,
        year: year,
        systemNo: SYSTEM_NO,
        hardwareToken: HARDWARE_TOKEN,
        clientMode: "BROWSER"
      }, function (response) {
        $("joinBtn").disabled = false;
        if (!response || !response.success) {
          toast((response && response.error) || "Login failed", "bad");
          return;
        }
        S.sessionId = response.data.sessionId;
        S.seat = response.data.seatAllocation ? response.data.seatAllocation.systemNo : null;
        setSeat(S.seat);
        localStorage.setItem("proctify-test-session", S.sessionId);
        localStorage.setItem("proctify-test-exam", S.exam.id);
        localStorage.setItem("proctify-test-reg", reg);
        renderLobbyInfo();
        show("lobbyView");
        startHeartbeat();
        refreshSeat();
        if (S.exam.status === "ACTIVE") {
          setTimeout(requestQuestion, 400);
        }
      });
    };

    if (socket.connected) doLogin();
    else socket.once("connect", doLogin);
  }

  function renderLobbyInfo() {
    var box = $("lobbyInfo");
    var rows = [
      ["Student", S.name],
      ["Register number", S.reg],
      ["Exam", (S.exam && S.exam.title) || "—"],
      ["Subject", (S.exam && S.exam.subject) || "—"],
      ["Duration", (S.exam ? S.exam.durationMinutes : "—") + " minutes"],
      ["Status", (S.exam && S.exam.status) || "—"]
    ];
    box.innerHTML = "";
    rows.forEach(function (row) {
      var key = document.createElement("div");
      key.textContent = row[0];
      var value = document.createElement("div");
      value.textContent = row[1];
      box.appendChild(key);
      box.appendChild(value);
    });
  }

  function refreshSeat() {
    if (!S.exam || !S.reg) return;
    fetch("/api/test/seating?examId=" + encodeURIComponent(S.exam.id) +
          "&registerNumber=" + encodeURIComponent(S.reg), { cache: "no-store" })
      .then(function (res) { return res.json(); })
      .then(function (data) { setSeat(data.seat ? data.seat.systemNo : null); })
      .catch(function () {});
  }

  var heartbeatTimer = null;
  function startHeartbeat() {
    if (heartbeatTimer) return;
    heartbeatTimer = setInterval(function () {
      if (!S.socket || !S.sessionId) return;
      S.socket.emit("student:heartbeat", {
        sessionId: S.sessionId,
        timestamp: new Date().toISOString(),
        currentQuestionIndex: S.answered,
        answeredCount: S.answered,
        focusState: document.hasFocus()
      });
    }, 10000);
  }

  // ── Questions ─────────────────────────────────────────────
  function requestQuestion() {
    var socket = S.socket;
    if (!socket || !S.sessionId || S.submitted) return;
    socket.emit("student:requestNextQuestion", { sessionId: S.sessionId }, function (response) {
      if (!response || !response.success) {
        if (!S.submitted) finish("Exam submitted");
        return;
      }
      S.question = response.data.question;
      S.timeLeft = response.data.timeRemainingSeconds || S.timeLeft;
      S.selected = null;
      renderQuestion();
    });
  }

  function renderQuestion() {
    show("examView");
    $("lock").classList.toggle("show", S.locked);
    var q = S.question;
    if (!q) return;

    $("qText").textContent = q.questionText;
    $("diffPill").textContent = q.difficulty;
    $("ptsPill").textContent = q.points + " pts";

    var wrap = $("optWrap");
    wrap.innerHTML = "";
    (q.options || []).slice().sort(function (a, b) { return a.index - b.index; })
      .forEach(function (option) {
        var button = document.createElement("button");
        button.className = "opt";
        button.type = "button";
        var key = document.createElement("span");
        key.className = "key";
        key.textContent = String.fromCharCode(65 + option.index);
        var text = document.createElement("span");
        text.textContent = option.text;
        button.appendChild(key);
        button.appendChild(text);
        if (S.selected === option.index) button.classList.add("sel");
        button.onclick = function () {
          if (S.locked) { toast("Input locked by invigilator", "warn"); return; }
          S.selected = option.index;
          Array.prototype.forEach.call(wrap.children, function (child) {
            child.classList.remove("sel");
          });
          button.classList.add("sel");
          $("answerBtn").disabled = false;
        };
        wrap.appendChild(button);
      });

    $("answerBtn").disabled = S.selected === null || S.locked;
    updateExamChrome();
  }

  function updateExamChrome() {
    $("qCounter").textContent = "Q" + (S.answered + 1) + (S.total ? " of " + S.total : "");
    $("timerLabel").textContent = fmt(S.timeLeft);
    $("timerLabel").className = "timer" + (S.timeLeft <= 300 ? " crit" : "");
    var pct = S.total ? Math.min(100, Math.round((S.answered / S.total) * 100)) : 0;
    $("examBar").style.width = pct + "%";
    if (S.question) {
      $("answerBtn").disabled = S.selected === null || S.locked;
    }
  }

  function answer() {
    if (!S.socket || !S.sessionId || !S.question || S.selected === null) return;
    if (S.locked) { toast("Input locked by invigilator", "warn"); return; }
    S.seq += 1;
    var payload = {
      sessionId: S.sessionId,
      questionId: S.question.id,
      chosenIndex: S.selected,
      seq: S.seq,
      timeSpentMs: 0
    };
    $("answerBtn").disabled = true;
    S.socket.emit("student:submitAnswer", payload, function (response) {
      if (response && response.success) {
        S.answered = response.data.questionsAnswered || (S.answered + 1);
        S.total = response.data.totalQuestions || S.total;
        requestQuestion();
      } else {
        $("answerBtn").disabled = false;
        toast((response && response.error) || "Answer rejected — retry", "bad");
      }
    });
  }

  function simulateViolation() {
    if (!S.socket || !S.sessionId) { toast("Join the lobby first", "warn"); return; }
    S.socket.emit("anticheat:violation", {
      sessionId: S.sessionId,
      violationType: "TAB_SWITCH",
      metadata: { source: "web-test-page", simulated: true },
      timestamp: new Date().toISOString()
    });
    toast("Violation sent to the proctor console", "warn");
  }

  function submitExam() {
    if (!S.socket || !S.sessionId) return;
    S.socket.emit("student:submitExam", { sessionId: S.sessionId }, function () {});
  }

  // ── Finish + results ──────────────────────────────────────
  function finish(message) {
    S.submitted = true;
    setBanner("");
    $("lock").classList.remove("show");
    $("doneTitle").textContent = "Exam submitted";
    $("doneMsg").textContent = message || "Your answers have been recorded.";
    show("doneView");
    pollResult(true);
  }

  function showResults() {
    if (S.sessionId) { finish("Exam complete. Loading results…"); }
  }

  function renderResult(data) {
    $("doneStatus").textContent = data.published ? "RESULTS PUBLISHED" : (data.status || "AWAITING RESULTS");
    if (!data.published) {
      $("resultBox").classList.add("hidden");
      $("doneMsg").textContent = data.message || "Waiting for your teacher to publish results…";
      return;
    }

    $("resultBox").classList.remove("hidden");
    $("scoreValue").textContent = String(data.score == null ? "—" : data.score);
    $("scoreMeta").innerHTML = "";
    [
      ["Out of", String(data.totalPossible)],
      ["Accuracy", (data.accuracyPct == null ? "—" : data.accuracyPct + "%")],
      ["Violations", String(data.violationCount)],
      ["Deduction", String(data.violationDeduction == null ? 0 : data.violationDeduction)],
      ["Highest tier", data.highestTierReached || "—"]
    ].forEach(function (row) {
      var key = document.createElement("div");
      key.textContent = row[0];
      var value = document.createElement("div");
      value.textContent = row[1];
      $("scoreMeta").appendChild(key);
      $("scoreMeta").appendChild(value);
    });
    $("scoreBar").style.width = Math.min(100, data.accuracyPct || 0) + "%";
    $("doneMsg").textContent = "Results published for " + data.studentName + " (" + data.registerNumber + ").";

    if (data.certificate) {
      $("certBox").classList.remove("hidden");
      $("certHash").textContent = "Verification: " + data.certificate.verificationHash.slice(0, 32) + "…";
      $("certPdf").href = data.certificate.pdfUrl;
      $("certJson").href = data.certificate.jsonUrl;
    } else {
      $("certBox").classList.add("hidden");
    }
  }

  function pollResult(immediate) {
    if (!S.sessionId) return;
    var fetchOnce = function () {
      fetch("/api/test/result?sessionId=" + encodeURIComponent(S.sessionId), { cache: "no-store" })
        .then(function (res) { return res.json(); })
        .then(function (data) {
          if (!data || data.error) return;
          renderResult(data);
          if (data.published && S.resultTimer) {
            clearInterval(S.resultTimer);
            S.resultTimer = null;
          }
        })
        .catch(function () {});
    };
    if (immediate) fetchOnce();
    if (S.resultTimer) return;
    S.resultTimer = setInterval(fetchOnce, 4000);
  }

  // ── Boot ──────────────────────────────────────────────────
  function setSeatPlaceholder() {
    var saved = localStorage.getItem("proctify-test-reg");
    if (saved) $("fReg").value = saved;
  }

  $("joinBtn").onclick = join;
  $("answerBtn").onclick = answer;
  $("submitBtn").onclick = submitExam;
  $("examViolationBtn").onclick = simulateViolation;
  $("lobbyViolationBtn").onclick = simulateViolation;
  $("refreshResultBtn").onclick = function () { pollResult(true); };
  $("restartBtn").onclick = function () {
    localStorage.removeItem("proctify-test-session");
    if (S.resultTimer) { clearInterval(S.resultTimer); S.resultTimer = null; }
    S.sessionId = null;
    S.question = null;
    S.submitted = false;
    $("resultBox").classList.add("hidden");
    $("certBox").classList.add("hidden");
    show("joinView");
    loadConfig();
  };

  ["1", "2", "3", "4"].forEach(function (key) {});
  document.addEventListener("keydown", function (event) {
    if (event.key >= "1" && event.key <= "4") {
      var index = Number(event.key) - 1;
      var buttons = $("optWrap").children;
      if (buttons[index]) buttons[index].click();
    }
    if (event.key === "Enter" && !$("examView").classList.contains("hidden")) {
      if (!$("answerBtn").disabled) answer();
    }
  });

  setSeatPlaceholder();
  setSeat(null);
  show("joinView");
  connect();
  loadConfig();

  // Recover an in-flight session after a reload (e.g. TV browser refresh).
  var savedSession = localStorage.getItem("proctify-test-session");
  if (savedSession) {
    S.sessionId = savedSession;
    S.reg = localStorage.getItem("proctify-test-reg") || "";
    S.name = "Student";
    show("doneView");
    pollResult(true);
  }
})();
</script>
</body>
</html>`;
