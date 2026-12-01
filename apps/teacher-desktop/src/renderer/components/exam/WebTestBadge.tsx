// ============================================================
// Proctify Teacher — Student Web Test Page badge
// ============================================================
// Shows http://<lan-ip>:3000/test with one-click copy + open. The URL comes
// from the embedded server (GET /api/test/info), so it always reflects the
// port that is actually listening on this machine.
// ============================================================

import { useCallback, useEffect, useState } from "react";
import { useAuthStore } from "../../store/authStore";
import { cn } from "../../lib/utils";
import toast from "react-hot-toast";

interface TestInfo {
  lanUrl: string;
  localUrl: string;
  port: number;
  urls: string[];
}

function copyWithFallback(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard
      .writeText(text)
      .then(() => true)
      .catch(() => copyWithFallbackLegacy(text));
  }
  return Promise.resolve(copyWithFallbackLegacy(text));
}

function copyWithFallbackLegacy(text: string): boolean {
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export function WebTestBadge({ compact = false }: { compact?: boolean }) {
  const serverUrl = useAuthStore((s) => s.serverUrl);
  const [info, setInfo] = useState<TestInfo | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch(`${serverUrl}/api/test/info`)
      .then((res) => res.json())
      .then((data: TestInfo) => {
        if (!cancelled) setInfo(data);
      })
      .catch(() => {
        /* server not up yet — the fallback URL is still shown */
      });
    return () => {
      cancelled = true;
    };
  }, [serverUrl]);

  const url = info?.lanUrl ?? `${serverUrl}/test`;

  const handleCopy = useCallback(async () => {
    const ok = await copyWithFallback(url);
    if (ok) {
      setCopied(true);
      toast.success("Student test page URL copied");
      setTimeout(() => setCopied(false), 2000);
    } else {
      toast.error(`Copy failed — the URL is ${url}`);
    }
  }, [url]);

  const handleOpen = useCallback(() => {
    window.open(url, "_blank", "noopener");
  }, [url]);

  if (compact) {
    return (
      <div className="flex items-center gap-1.5">
        <button
          onClick={handleCopy}
          title={`Copy ${url}`}
          className={cn(
            "text-[10px] font-mono px-2 py-1 rounded-md border transition-colors max-w-[230px] truncate",
            copied
              ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-400"
              : "border-[#1F2937] text-slate-400 hover:text-white hover:border-cobalt-500/40"
          )}
        >
          {copied ? "✓ Copied LAN URL" : url}
        </button>
        <button
          onClick={handleOpen}
          title="Open the student web test page in your browser"
          className="text-[10px] px-2 py-1 rounded-md bg-cobalt-500/15 text-cobalt-300 border border-cobalt-500/30 hover:bg-cobalt-500/25 transition-colors"
        >
          🌐 Web Test Page
        </button>
      </div>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-xs font-mono text-slate-300 bg-[#0B1120] border border-[#374151] rounded-lg px-3 py-1.5">
        {url}
      </span>
      <button
        onClick={handleCopy}
        className={cn(
          "text-xs px-3 py-1.5 rounded-lg border transition-colors",
          copied
            ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-400"
            : "border-[#374151] text-slate-300 hover:text-white hover:border-cobalt-500/40"
        )}
      >
        {copied ? "✓ Copied" : "Copy LAN URL"}
      </button>
      <button
        onClick={handleOpen}
        className="text-xs px-3 py-1.5 rounded-lg bg-cobalt-500 text-white hover:bg-cobalt-600 transition-colors"
      >
        Open Web Test Page
      </button>
    </div>
  );
}
