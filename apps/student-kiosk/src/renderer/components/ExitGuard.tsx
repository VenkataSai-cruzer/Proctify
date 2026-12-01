// ============================================================
// Proctify Student Kiosk — Emergency Exit Guard
// ============================================================
// A full-screen kiosk must never trap the person testing it. Ctrl+Shift+Q in
// the main process either quits immediately (PROCTIFY_HOME_TEST=1) or opens
// this PIN dialog. A correct PIN calls kiosk:unlock, then kiosk:exit.
// ============================================================

import { useEffect, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";

export function ExitGuard() {
  const [open, setOpen] = useState(false);
  const [pin, setPin] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [homeTest, setHomeTest] = useState(false);

  useEffect(() => {
    const api = window.kioskAPI;
    if (!api) return;

    api.isHomeTest().then((value) => setHomeTest(!!value)).catch(() => undefined);
    api.onExitPrompt((data) => {
      setHomeTest(!!data?.homeTest);
      setPin("");
      setError("");
      setOpen(true);
    });
  }, []);

  const submit = async () => {
    const api = window.kioskAPI;
    if (!api || busy) return;
    if (pin.trim().length === 0) {
      setError("Enter the invigilator PIN");
      return;
    }
    setBusy(true);
    try {
      const ok = await api.unlock(pin.trim());
      if (!ok) {
        setError("Incorrect PIN");
        return;
      }
      await api.requestExit();
      setOpen(false);
    } catch {
      setError("Could not exit — try again");
    } finally {
      setBusy(false);
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-[100] bg-slate-900/70 backdrop-blur-sm flex items-center justify-center p-6"
        >
          <motion.div
            initial={{ scale: 0.96, y: 8 }}
            animate={{ scale: 1, y: 0 }}
            className="bg-white rounded-2xl shadow-2xl w-full max-w-sm p-6 space-y-4"
          >
            <div>
              <h2 className="text-lg font-bold text-slate-800">Exit kiosk</h2>
              <p className="text-xs text-slate-500 mt-1">
                {homeTest
                  ? "Home test mode is active — the window stays windowed and can be closed normally."
                  : "Enter the invigilator PIN to leave full-screen lockdown."}
              </p>
            </div>

            <input
              autoFocus
              type="password"
              value={pin}
              onChange={(e) => { setPin(e.target.value); setError(""); }}
              onKeyDown={(e) => { if (e.key === "Enter") void submit(); }}
              placeholder="Invigilator PIN"
              className="w-full px-3 py-2.5 rounded-xl border border-slate-200 bg-slate-50 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-cobalt-400"
            />

            {error && <p className="text-xs text-red-500">{error}</p>}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="px-4 py-2 rounded-lg text-xs font-semibold bg-slate-100 text-slate-600 hover:bg-slate-200"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void submit()}
                disabled={busy}
                className="px-4 py-2 rounded-lg text-xs font-semibold bg-cobalt-500 text-white hover:bg-cobalt-600 disabled:opacity-50"
              >
                {busy ? "Unlocking…" : "Unlock & Exit"}
              </button>
            </div>

            <p className="text-[10px] text-slate-400">
              Shortcut: Ctrl+Shift+Q · Set <code className="font-mono">KIOSK_UNLOCK_CODE</code> to change the PIN.
            </p>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
