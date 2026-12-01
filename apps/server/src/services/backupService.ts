// ============================================================
// Proctify Server — Automated pre-exam SQLite backups
// ============================================================
// The database runs in WAL mode, so a plain file copy can miss the -wal
// content. `VACUUM INTO` produces a consistent snapshot while the server is
// live; a file copy is kept as a fallback for older SQLite builds.
// ============================================================

import fs from "fs";
import path from "path";
import { prisma } from "../utils/prismaClient";
import { logger } from "../utils/logger";

const MAX_BACKUPS = 10;

function resolveDbPath(): string | null {
  const url = process.env.DATABASE_URL;
  if (!url || !url.startsWith("file:")) return null;
  const dbPath = url.slice("file:".length).split("?")[0] ?? "";
  return dbPath.length > 0 ? path.resolve(dbPath) : null;
}

function backupDirFor(dbPath: string): string {
  return path.join(path.dirname(dbPath), "backups");
}

function prune(dir: string, keep: number): void {
  try {
    const files = fs
      .readdirSync(dir)
      .filter((file) => file.endsWith(".db"))
      .map((file) => ({ file, time: fs.statSync(path.join(dir, file)).mtimeMs }))
      .sort((a, b) => b.time - a.time);

    for (const { file } of files.slice(keep)) {
      fs.unlinkSync(path.join(dir, file));
    }
  } catch {
    /* pruning is best-effort */
  }
}

/**
 * Snapshot the database. Returns the backup path, or null when there is no
 * file-backed database (e.g. an in-memory test database).
 */
export async function createDatabaseBackup(reason: string): Promise<string | null> {
  const dbPath = resolveDbPath();
  if (!dbPath || !fs.existsSync(dbPath)) return null;

  const dir = backupDirFor(dbPath);
  fs.mkdirSync(dir, { recursive: true });

  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const target = path.join(dir, `proctify-${reason}-${stamp}.db`);

  try {
    const escaped = target.replace(/'/g, "''");
    await prisma.$executeRawUnsafe(`VACUUM INTO '${escaped}'`);
  } catch (error) {
    try {
      fs.copyFileSync(dbPath, target);
    } catch (copyError) {
      logger.error("Pre-exam database backup failed", {
        reason,
        error: (error as Error).message,
        copyError: (copyError as Error).message,
      });
      return null;
    }
  }

  prune(dir, MAX_BACKUPS);
  logger.info("Database backup created", { reason, path: target });
  return target;
}

/** Backups currently on disk (newest first). */
export function listBackups(): { name: string; sizeKB: number; createdAt: string }[] {
  const dbPath = resolveDbPath();
  if (!dbPath) return [];
  const dir = backupDirFor(dbPath);
  if (!fs.existsSync(dir)) return [];

  return fs
    .readdirSync(dir)
    .filter((file) => file.endsWith(".db"))
    .map((file) => {
      const stat = fs.statSync(path.join(dir, file));
      return {
        name: file,
        sizeKB: Math.round(stat.size / 1024),
        createdAt: stat.mtime.toISOString(),
      };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
