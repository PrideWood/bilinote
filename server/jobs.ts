import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export type JobStatus =
  | "queued"
  | "extracting_audio"
  | "transcribing"
  | "summarizing"
  | "done"
  | "failed";

export interface TranscriptSegment {
  start: number;
  end?: number;
  timestamp: string;
  text: string;
}

export interface KnowledgeSummary {
  overview: string;
  coreConclusions: string[];
  knowledgeTree: Array<{
    topic: string;
    points: string[];
  }>;
  logicFlow: Array<{
    title: string;
    explanation: string;
  }>;
  timelineNotes: Array<{
    timestamp: string;
    note: string;
  }>;
  terms: Array<{
    term: string;
    definition: string;
  }>;
  mindMap?: MindMapSummaryNode[];
  reviewQuestions: string[];
  model: string;
}

export interface MindMapSummaryNode {
  title: string;
  timestamp?: string;
  summary?: string;
  children?: MindMapSummaryNode[];
}

export type TranscriptSource = "manual" | "subtitle" | "whisper" | "cache";
export type TaskPurpose = "knowledge" | "subtitles";

export interface JobResult {
  video: {
    originalName: string;
    sourceUrl?: string;
    playbackUrl?: string;
    embedUrl?: string;
    storedPath?: string;
    subtitlePath?: string;
    audioPath?: string;
  };
  transcript: TranscriptSegment[];
  playbackCaptions?: TranscriptSegment[];
  originalTranscript?: TranscriptSegment[];
  summary?: KnowledgeSummary;
  processing?: {
    transcriptSource: TranscriptSource;
    label: string;
    detail?: string;
    whisperModel?: string;
    purpose?: TaskPurpose;
    speechLanguage?: string;
  };
}

export interface JobRecord {
  id: string;
  sourceName?: string;
  status: JobStatus;
  progress: number;
  message: string;
  createdAt: string;
  updatedAt: string;
  error: string | null;
  result: JobResult | null;
}

const jobStorePath = path.resolve(process.env.JOBS_STORE_PATH || "uploads/jobs.json");
let invalidHistory = false;
const jobs = loadPersistedJobs();

export function canCheckHistory() {
  return !invalidHistory && existsSync(jobStorePath);
}

export function createJob(message = "任务已创建", sourceName?: string): JobRecord {
  const now = new Date().toISOString();
  const job: JobRecord = {
    id: randomUUID(),
    sourceName,
    status: "queued",
    progress: 0,
    message,
    createdAt: now,
    updatedAt: now,
    error: null,
    result: null
  };
  jobs.set(job.id, job);
  persistJobs();
  return job;
}

export function getJob(id: string): JobRecord | undefined {
  return jobs.get(id);
}

export function listJobs(): JobRecord[] {
  return [...jobs.values()].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

export function updateJob(id: string, patch: Partial<JobRecord>): JobRecord {
  const job = jobs.get(id);
  if (!job) {
    throw new Error("任务不存在");
  }

  const updated = {
    ...job,
    ...patch,
    updatedAt: new Date().toISOString()
  };
  jobs.set(id, updated);
  persistJobs();
  return updated;
}

export function deleteJob(id: string): boolean {
  const deleted = jobs.delete(id);
  if (deleted) {
    persistJobs();
  }
  return deleted;
}

export function failInterruptedJobs(): number {
  let count = 0;
  for (const [id, job] of jobs) {
    if (job.status === "done" || job.status === "failed") {
      continue;
    }
    count += 1;
    jobs.set(id, {
      ...job,
      status: "failed",
      message: "服务曾中断；已保留完成的分段结果，可重新创建任务继续处理",
      error: "服务中断导致任务停止",
      updatedAt: new Date().toISOString()
    });
  }
  if (count > 0) {
    persistJobs();
  }
  return count;
}

function loadPersistedJobs(): Map<string, JobRecord> {
  if (!existsSync(jobStorePath)) {
    return new Map();
  }

  try {
    const raw = readFileSync(jobStorePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      invalidHistory = true;
      return new Map();
    }

    const records = parsed.filter(isJobRecord);
    const loaded = new Map(records.map((job) => [job.id, job]));
    invalidHistory = loaded.size !== parsed.length;
    return loaded;
  } catch {
    invalidHistory = true;
    return new Map();
  }
}

function persistJobs() {
  mkdirSync(path.dirname(jobStorePath), { recursive: true });
  writeFileSync(jobStorePath, JSON.stringify([...jobs.values()], null, 2));
}

function isJobRecord(value: unknown): value is JobRecord {
  if (!value || typeof value !== "object") {
    return false;
  }

  const record = value as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    typeof record.status === "string" &&
    typeof record.progress === "number" &&
    typeof record.message === "string" &&
    typeof record.createdAt === "string" &&
    typeof record.updatedAt === "string" &&
    (record.error === null || typeof record.error === "string") &&
    (record.result === null || typeof record.result === "object")
  );
}
