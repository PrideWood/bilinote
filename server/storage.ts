import { createHash, randomUUID } from "node:crypto";
import { lstatSync, rmdirSync, unlinkSync } from "node:fs";
import { lstat, open, readdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Preview, StoragePolicy } from "./storage-types.js";
import type { JobRecord } from "./jobs.js";

export const day = 86_400_000;
export const defaultPolicy: StoragePolicy = { enabled: false, videoDays: 7, audioDays: 1, failedDays: 7, orphanDays: 7 };

export function parsePolicy(value: unknown): StoragePolicy | undefined {
  if (!value || typeof value !== "object") return;
  const { enabled, videoDays, audioDays, failedDays, orphanDays } = value as StoragePolicy;
  if (typeof enabled !== "boolean" ||
      ![videoDays, audioDays, failedDays, orphanDays].every(n => Number.isInteger(n) && n >= 1 && n <= 365)) return;
  return { enabled, videoDays, audioDays, failedDays, orphanDays };
}

export async function readPolicy(root: string): Promise<StoragePolicy> {
  try {
    const policy = parsePolicy(JSON.parse(await readFile(path.join(root, "storage.json"), "utf8")));
    if (!policy) throw new Error("存储设置无效，请检查 storage.json");
    return policy;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return defaultPolicy;
    throw error;
  }
}

export async function savePolicy(root: string, policy: StoragePolicy) {
  const target = path.join(root, "storage.json");
  const temporary = target + "." + randomUUID();
  await writeFile(temporary, JSON.stringify(policy, null, 2), { flag: "wx" });
  await rename(temporary, target);
}

interface MediaFile {
  file: string;
  size: number;
  mtimeMs: number;
  ino: number;
  kind: "videos" | "audio";
  ownerId?: string;
  chunkDir?: string;
  orphanMedia: boolean;
}

export interface StorageState {
  jobs: JobRecord[];
  busy: Set<string>;
  pending: Set<string>;
  uploading: boolean;
  historyValid: boolean;
}

const jobPrefix = /^([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\./i;

// Multer also stores extensionless SRT/VTT uploads in videos. Never expire
// an unreferenced upload based on its random filename alone.
async function hasMediaHeader(file: string) {
  const handle = await open(file, "r");
  try {
    const header = Buffer.alloc(12);
    const { bytesRead } = await handle.read(header, 0, 12, 0);
    if (bytesRead < header.length) return false;
    const mpeg = (header.readUInt16BE() & 0xffe0) === 0xffe0 && header[1] < 0xfe;
    return mpeg || header.toString("ascii", 4, 8) === "ftyp" ||
      header.readUInt32BE() === 0x1a45dfa3 ||
      ["OggS", "fLaC"].includes(header.toString("ascii", 0, 4)) ||
      (header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WAVE") ||
      header.toString("ascii", 0, 3) === "ID3";
  } finally {
    await handle.close();
  }
}

export async function scanStorage(root: string) {
  const usage = { videos: 0, audio: 0, other: 0 };
  const files: MediaFile[] = [];
  async function walk(dir: string, kind: keyof typeof usage, chunkDir?: string) {
    for (const name of await readdir(dir)) {
      const file = path.join(dir, name);
      try {
        const info = await lstat(file);
        if (info.isDirectory()) {
          if (dir === root && ["videos", "audio", "cache", "transcripts", "subtitles"].includes(name)) {
            await walk(file, name === "videos" || name === "audio" ? name : "other");
          } else if (kind === "audio" && !chunkDir && jobPrefix.test(name) && /\.(speech-)?chunks$/.test(name)) {
            await walk(file, "audio", file);
          } else if (kind === "other" && dir !== root) {
            await walk(file, "other");
          }
          continue;
        }
        if (!info.isFile()) continue;
        usage[kind] += info.size;
        if (kind === "other") continue;
        const ownerId = jobPrefix.exec(chunkDir ? path.basename(chunkDir) : name)?.[1];
        if (kind === "audio" && (!ownerId || !(chunkDir ? /^chunk-\d+\.wav$/i : /\.wav$/i).test(name))) continue;
        if (kind === "videos" && !/^[a-f0-9]{32}$/i.test(name)) continue;
        const { size, mtimeMs, ino } = info;
        files.push({ file, kind, size, mtimeMs, ino, ownerId, chunkDir,
          orphanMedia: kind === "audio" || await hasMediaHeader(file) });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  if (!(await lstat(root)).isDirectory()) throw new Error("存储目录必须是普通目录");
  await walk(root, "other");
  return { usage, files };
}

export function planCleanup(inventory: Awaited<ReturnType<typeof scanStorage>>, policy: StoragePolicy,
                            state: StorageState, now = Date.now()) {
  if (!state.historyValid && inventory.files.length) throw new Error("无法核对任务历史，已暂停清理");
  const jobs = new Map(state.jobs.map(job => [job.id, job]));
  const owners = new Map<string, JobRecord[]>();
  const protectedPaths = new Set(state.pending);
  for (const job of state.jobs) {
    const video = job.result?.video;
    if (video?.subtitlePath) protectedPaths.add(path.resolve(video.subtitlePath));
    for (const file of [video?.storedPath, video?.audioPath]) {
      if (!file) continue;
      const key = path.resolve(file);
      owners.set(key, [...(owners.get(key) ?? []), job]);
    }
  }

  const groups = {
    videos: { count: 0, bytes: 0 }, audio: { count: 0, bytes: 0 },
    failed: { count: 0, bytes: 0 }, orphan: { count: 0, bytes: 0 }
  };
  const candidates: MediaFile[] = [];
  let bytes = 0;
  for (const item of inventory.files) {
    if (protectedPaths.has(item.file)) continue;
    const related = new Set(owners.get(item.file));
    const owner = item.ownerId && jobs.get(item.ownerId);
    if (owner) related.add(owner);
    if (!related.size && (!item.orphanMedia || state.uploading)) continue;
    const linked = [...related];
    if (linked.some(job => state.busy.has(job.id) || !["done", "failed"].includes(job.status))) continue;
    const normalDays = item.kind === "audio" ? policy.audioDays : policy.videoDays;
    const expires = linked.length
      ? Math.max(...linked.map(job => Math.max(item.mtimeMs, Date.parse(job.updatedAt)) +
          day * (job.status === "failed" ? policy.failedDays : normalDays)))
      : item.mtimeMs + day * policy.orphanDays;
    if (!(expires <= now)) continue;
    const group = !linked.length ? groups.orphan : linked.some(job => job.status === "failed") ? groups.failed : groups[item.kind];
    group.count++;
    group.bytes += item.size;
    bytes += item.size;
    candidates.push(item);
  }
  candidates.sort((a, b) => a.file.localeCompare(b.file));
  const token = createHash("sha256").update(JSON.stringify([policy, candidates, groups])).digest("hex");
  return { candidates, preview: { usage: inventory.usage, groups, count: candidates.length, bytes, token } satisfies Preview["preview"] };
}

// Keep the final live job check and unlink in the same event-loop turn so
// a retry cannot start between them. Never recursively remove a directory.
export function executeCleanup(root: string, candidates: MediaFile[]) {
  let count = 0, bytes = 0, failed = 0;
  const emptyDirs = new Set<string>();
  for (const item of candidates) {
    try {
      const base = path.join(root, item.kind);
      if (!lstatSync(root).isDirectory() || !lstatSync(base).isDirectory() ||
          (item.chunkDir && (path.dirname(item.chunkDir) !== base || !lstatSync(item.chunkDir).isDirectory())) ||
          path.dirname(item.file) !== (item.chunkDir ?? base)) throw new Error("存储目录已变更");
      const info = lstatSync(item.file);
      if (!info.isFile() || info.ino !== item.ino || info.mtimeMs !== item.mtimeMs || info.size !== item.size) {
        throw new Error("文件已变更");
      }
      unlinkSync(item.file);
      count++;
      bytes += item.size;
      if (item.chunkDir) emptyDirs.add(item.chunkDir);
    } catch {
      failed++;
    }
  }
  for (const dir of emptyDirs) {
    try { rmdirSync(dir); } catch { /* Keep non-empty chunk folders. */ }
  }
  return { count, bytes, failed };
}
