// ============================================================
// SecureAssess — CCTV Picture-in-Picture Feed
// Shows engine health, camera status and graceful fallback
// messaging when the Python vision worker has no webcam.
// ============================================================

import { useEffect, useState } from "react";
import { useExamStore } from "../../store/examStore";
import { cn } from "../../lib/utils";
import { motion } from "framer-motion";

export function CctvPip() {
  const frame       = useExamStore((s) => s.cctvFrame);
  const connected   = useExamStore((s) => s.cctvConnected);
  const pipVisible  = useExamStore((s) => s.cctvPipVisible);
  const toggle      = useExamStore((s) => s.toggleCctvPip);
  const cameraSrc   = useExamStore((s) => s.cctvCameraSource);
  const fps         = useExamStore((s) => s.cctvFps);
  const lastFrameAt = useExamStore((s) => s.cctvLastFrameAt);

  // Re-evaluate frame freshness every 2s so a stalled feed degrades visibly
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 2000);
    return () => clearInterval(t);
  }, []);

  const frameAge = lastFrameAt ? Date.now() - lastFrameAt : Infinity;
  const frameLive = connected && frameAge < 5000;
  const engineLabel = connected
    ? frameLive ? "ENGINE LIVE" : "ENGINE IDLE"
    : "ENGINE OFFLINE";

  return (
    <div className="bg-[#111827] border border-[#1F2937] rounded-xl overflow-hidden">
      {/* Header */}
      <div className="flex items-center justify-between px-3 py-2 border-b border-[#1F2937]">
        <div className="flex items-center gap-2">
          <span className={cn(
            "w-1.5 h-1.5 rounded-full",
            frameLive ? "bg-emerald-500 animate-pulse"
              : connected ? "bg-amber-500"
              : "bg-red-500"
          )} />
          <span className="text-xs font-medium text-slate-300">CCTV Feed</span>
        </div>
        <button onClick={toggle} className="text-slate-500 hover:text-white text-[10px] transition-colors">
          {pipVisible ? "▲ Hide" : "▼ Show"}
        </button>
      </div>

      {/* Engine health strip */}
      <div className="flex items-center justify-between px-3 py-1 border-b border-[#1F2937] bg-[#0B1120]">
        <span className={cn(
          "text-[9px] font-bold tracking-wide",
          frameLive ? "text-emerald-400" : connected ? "text-amber-400" : "text-red-400"
        )}>
          {engineLabel}
        </span>
        <span className="text-[9px] text-slate-500 font-mono truncate max-w-[110px]">
          {connected
            ? `${cameraSrc || "camera?"}${fps > 0 ? ` · ${fps}fps` : ""}`
            : "no worker"}
        </span>
      </div>

      {/* Feed */}
      <motion.div
        initial={false}
        animate={{ height: pipVisible ? "auto" : 0 }}
        transition={{ type: "spring", stiffness: 300, damping: 30 }}
        className="overflow-hidden"
      >
        {frame && frameLive ? (
          <img
            src={`data:image/jpeg;base64,${frame}`}
            alt="Live CCTV feed"
            className="w-full object-cover"
            style={{ imageRendering: "auto" }}
          />
        ) : (
          <div className="h-32 flex flex-col items-center justify-center gap-2 px-3 text-center">
            <svg className="w-6 h-6 text-slate-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
              <path strokeLinecap="round" strokeLinejoin="round"
                d="M15 10l4.553-2.069A1 1 0 0121 8.869v6.262a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z" />
            </svg>
            {connected ? (
              <>
                <p className="text-[11px] text-slate-500">
                  {frame ? "Feed stalled — waiting for frames…" : "Connected · waiting for first frame"}
                </p>
                <p className="text-[9px] text-slate-600">
                  Make sure the vision worker has an attached camera.
                </p>
              </>
            ) : (
              <>
                <p className="text-[11px] text-slate-500">CCTV service not connected</p>
                <p className="text-[9px] text-slate-600">
                  Start the vision worker to enable proctoring cameras. Detection alerts still arrive from client anti-cheat.
                </p>
              </>
            )}
          </div>
        )}
      </motion.div>
    </div>
  );
}
