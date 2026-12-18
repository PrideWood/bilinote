import "dotenv/config";
import cors from "cors";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import express from "express";
import multer from "multer";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { access, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import {
  buildTranscript,
  fetchBilibiliAudioUrl,
  fetchSubtitleLines,
  fetchVideoInfo,
  isTranscriptRelevantToTitle,
  transcriptToText
} from "./bilibili.js";
import {
  canCheckHistory,
  createJob,
  deleteJob,
  failInterruptedJobs,
  getJob,
  listJobs,
  updateJob,
  type JobResult,
  type JobRecord,
  type KnowledgeSummary,
  type TaskPurpose,
  type TranscriptSegment
} from "./jobs.js";
import { enqueueJob, sortBatchFiles } from "./job-queue.js";
import {
  correctTranscriptSegments,
  summarizeKnowledgeTranscript,
  summarizeTranscript,
  type ClientApiConfig
} from "./summarizer.js";
import {
  mergeTranscriptSegments,
  formatSubtitleSegments,
  groupSubtitleTranscript,
  parseSubtitleText,
  parsePlainTranscript,
  segmentsToSrt,
  segmentsToTxt,
  transcribeAudio,
  transcriptSegmentsToText
} from "./transcriber.js";
import {
  ensureStorageDirs,
  downloadAudioFromOnlineVideo,
  downloadSubtitleFromOnlineVideo,
  audioOutputDir,
  extractAudio,
  extractEmbeddedSubtitle,
  extractAudioFromUrl,
  isDirectVideoUrl,
  isSupportedSubtitle,
  isSupportedVideo,
  processedCacheDir,
  subtitleOutputDir,
  transcriptOutputDir,
  uploadRoot,
  videoUploadDir
} from "./video.js";
import { createZip } from "./zip.js";
import { capitalizeSentenceStarts } from "./transcript-text.js";
import { storageManager } from "./storage-routes.js";

const execFileAsync = promisify(execFile);
const app = express();
const port = Number(process.env.PORT ?? 3001);
const maxUploadMb = Number(process.env.MAX_UPLOAD_MB || 2048);
const whisperModelsDir = path.resolve(process.env.WHISPER_MODELS_DIR || "models");
const defaultWhisperModelPath = path.resolve(
  process.env.WHISPER_MODEL_PATH || path.join(whisperModelsDir, "ggml-large-v3-turbo.bin")
);
const activeJobControllers = new Map<string, AbortController>();
const pendingJobFiles = new Map<string, string[]>();
const lockedForBatchDeletion = new Set<string>();
const streamingJobs = new Map<express.Response, string>();

const whisperModelCandidates = [
  { id: "tiny", filename: "ggml-tiny.bin", label: "Tiny", size: "75 MB", hint: "最快，适合短测试或清晰人声；准确率最低，CPU 也能轻松运行" },
  { id: "base", filename: "ggml-base.bin", label: "Base", size: "142 MB", hint: "轻量，适合普通短视频粗略笔记；资源占用很低" },
  { id: "small", filename: "ggml-small.bin", label: "Small", size: "466 MB", hint: "速度和准确率均衡；适合大多数清晰课程/访谈" },
  { id: "medium", filename: "ggml-medium.bin", label: "Medium", size: "1.5 GB", hint: "更稳，适合口音或嘈杂内容；转写速度明显更慢" },
  {
    id: "large-v3-turbo",
    filename: "ggml-large-v3-turbo.bin",
    label: "Large v3 Turbo",
    size: "1.5 GB",
    hint: "默认高准确率，资源占用更高；适合质量要求高或复杂音频"
  }
].map((model) => ({
  ...model,
  url: `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${model.filename}`
}));

await ensureStorageDirs();
failInterruptedJobs();

const upload = multer({
  dest: videoUploadDir,
  limits: {
    fileSize: maxUploadMb * 1024 * 1024
  }
});

let uploadsInProgress = 0;
const storage = storageManager(uploadRoot, () => ({
  jobs: listJobs(),
  busy: new Set([...activeJobControllers.keys(), ...lockedForBatchDeletion, ...streamingJobs.values()]),
  pending: new Set([...pendingJobFiles.values()].flat().map(file => path.resolve(file))),
  uploading: uploadsInProgress > 0,
  historyValid: canCheckHistory()
}));

app.use("/api/storage", express.json({ limit: "4kb" }), storage.router);
app.use(cors());
app.use(express.json({ limit: "1mb" }));

app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});

app.get("/api/system-dependencies", async (_req, res) => {
  res.json(await getSystemDependencyStatus());
});

app.post("/api/system-dependencies/install", async (_req, res) => {
  try {
    if (process.platform !== "darwin") {
      return res.status(400).json({ error: "一键安装目前仅支持 macOS + Homebrew。" });
    }
    if (!(await commandExists("brew"))) {
      return res.status(400).json({ error: "未检测到 Homebrew。请先安装 Homebrew 后重试。" });
    }

    await execFileAsync("brew", ["install", "ffmpeg", "yt-dlp", "whisper-cpp"], {
      timeout: Number(process.env.SYSTEM_DEPENDENCY_INSTALL_TIMEOUT_MS || 10 * 60 * 1000)
    });
    return res.json(await getSystemDependencyStatus());
  } catch (error) {
    const message = error instanceof Error ? error.message : "系统依赖安装失败";
    return res.status(500).json({ error: message, status: await getSystemDependencyStatus() });
  }
});

app.get("/api/whisper-models", async (_req, res) => {
  res.json({
    defaultModelPath: defaultWhisperModelPath,
    modelsDir: whisperModelsDir,
    models: await listWhisperModels()
  });
});

app.post("/api/whisper-models/install", async (req, res) => {
  try {
    const id = String(req.body?.id ?? "").trim();
    const candidate = whisperModelCandidates.find((model) => model.id === id);
    if (!candidate) {
      return res.status(400).json({ error: "未知的 Whisper 模型" });
    }

    await mkdir(whisperModelsDir, { recursive: true });
    const modelPath = path.join(whisperModelsDir, candidate.filename);
    try {
      const existing = await stat(modelPath);
      if (existing.size > 0) {
        return res.json({ ok: true, modelPath, models: await listWhisperModels() });
      }
    } catch {
      // Download below.
    }

    const response = await fetch(candidate.url);
    if (!response.ok) {
      throw new Error(`模型下载失败：HTTP ${response.status}`);
    }
    if (!response.body) {
      throw new Error("模型下载失败：响应体为空");
    }
    await pipeline(Readable.fromWeb(response.body), createWriteStream(modelPath));
    return res.json({ ok: true, modelPath, models: await listWhisperModels() });
  } catch (error) {
    const message = error instanceof Error ? error.message : "模型安装失败";
    return res.status(500).json({ error: message });
  }
});

// Derive availability without rewriting job history or resetting retention
// when only an intermediate audio file was removed.
function availableVideo(video: JobResult["video"]) {
  const mediaCleaned = Boolean(video.storedPath && !existsSync(video.storedPath));
  return {
    ...video,
    storedPath: mediaCleaned ? undefined : video.storedPath,
    audioPath: video.audioPath && existsSync(video.audioPath) ? video.audioPath : undefined,
    mediaCleaned
  };
}

app.get("/api/jobs", (_req, res) => {
  res.json(
    listJobs().map((job) => ({
      id: job.id,
      sourceName: job.sourceName,
      canRetry: canRetryJob(job),
      status: job.status,
      progress: job.progress,
      message: job.message,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      error: job.error,
      result: job.result
        ? {
            video: availableVideo(job.result.video),
            transcriptCount: job.result.transcript.length,
            duration: estimateDuration(job.result.transcript),
            processing: job.result.processing
          }
        : null
    }))
  );
});

app.post("/api/jobs/batch-delete", async (req, res) => {
  const ids = parseBatchJobIds(req.body?.ids);
  if (!ids) return res.status(400).json({ error: "请选择要删除的历史任务（最多 500 项）" });
  const selected = ids.map((id) => getJob(id));
  if (selected.some((job) => !job)) return res.status(404).json({ error: "部分任务已不存在，请刷新后重试" });
  if (selected.some((job) => job!.status !== "done" && job!.status !== "failed")) {
    return res.status(409).json({ error: "正在处理的任务不能批量删除" });
  }
  for (const id of ids) lockedForBatchDeletion.add(id);
  try {
    for (const job of selected as JobRecord[]) {
      await cleanupGeneratedJobFiles(job);
      deleteJob(job.id);
    }
    return res.json({ deleted: ids.length });
  } catch (error) {
    return res.status(500).json({ error: error instanceof Error ? error.message : "批量删除失败" });
  } finally {
    for (const id of ids) lockedForBatchDeletion.delete(id);
  }
});

app.post("/api/jobs/batch-export", (req, res) => {
  const ids = parseBatchJobIds(req.body?.ids);
  const format = req.body?.format;
  if (!ids) return res.status(400).json({ error: "请选择要导出的历史任务（最多 500 项）" });
  if (format !== "srt" && format !== "txt" && format !== "md") {
    return res.status(400).json({ error: "不支持的导出格式" });
  }
  const selected = ids.map((id) => getJob(id));
  if (selected.some((job) => job?.status !== "done" || !job.result)) {
    return res.status(409).json({ error: "只能批量导出已完成的任务" });
  }
  const usedNames = new Set<string>();
  const entries = (selected as JobRecord[]).map((rawJob) => {
    const job = withCorrectedTranscript(rawJob);
    const result = job.result!;
    const baseName = buildDownloadFilename(result.video.originalName, format);
    let name = baseName;
    if (usedNames.has(name)) {
      const extension = path.extname(baseName);
      name = `${baseName.slice(0, -extension.length)}-${job.id.slice(0, 8)}${extension}`;
    }
    usedNames.add(name);
    const data = format === "srt"
      ? segmentsToSrt(result.playbackCaptions ?? result.transcript)
      : format === "txt" ? segmentsToTxt(result.transcript) : buildNotesMarkdown(job);
    return { name, data };
  });
  const archive = createZip(entries);
  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", contentDisposition(`bilinote-export-${format}.zip`));
  return res.send(archive);
});

function parseBatchJobIds(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 500 || value.some((id) => typeof id !== "string")) {
    return null;
  }
  const ids = [...new Set(value as string[])];
  return ids.every((id) => id.length > 0 && id.length < 100) ? ids : null;
}

app.post("/api/jobs", (_req, res, next) => {
  uploadsInProgress++;
  res.once("close", () => { uploadsInProgress--; });
  next();
}, upload.fields([{ name: "video", maxCount: 100 }, { name: "subtitle", maxCount: 1 }]), async (req, res) => {
  let uploadedPaths: string[] = [];
  let filesHandedOff = false;
  try {
    const files = req.files as { video?: Express.Multer.File[]; subtitle?: Express.Multer.File[] } | undefined;
    const videoFiles = sortBatchFiles(files?.video ?? []);
    const subtitleFile = files?.subtitle?.[0];
    uploadedPaths = [...videoFiles.map((file) => file.path), subtitleFile?.path].filter(
      (filePath): filePath is string => Boolean(filePath)
    );
    const manualTranscript = String(req.body?.manualTranscript ?? "").trim();
    if (videoFiles.length === 0 && !manualTranscript && !subtitleFile) {
      return res.status(400).json({ error: "请上传视频文件或粘贴 transcript" });
    }

    if (videoFiles.some((file) => !isSupportedVideo(file.originalname))) {
      await cleanupUploadedPaths(uploadedPaths);
      return res.status(400).json({ error: "存在不支持的音视频文件" });
    }

    if (videoFiles.length > 1 && (subtitleFile || manualTranscript)) {
      await cleanupUploadedPaths(uploadedPaths);
      return res.status(400).json({ error: "批量上传不能共用一个字幕文件或手动 transcript" });
    }

    if (subtitleFile && !isSupportedSubtitle(subtitleFile.originalname)) {
      await cleanupUploadedPaths(uploadedPaths);
      return res.status(400).json({ error: "暂只支持 srt、vtt 字幕文件" });
    }

    const inputs = videoFiles.length ? videoFiles : [undefined];
    const jobs = inputs.map((file) => {
      const job = createJob("任务已加入队列", file ? normalizeUploadFilename(file.originalname) : undefined);
      const controller = new AbortController();
      activeJobControllers.set(job.id, controller);
      pendingJobFiles.set(job.id, [file?.path, subtitleFile?.path].filter((value): value is string => Boolean(value)));
      return { job, controller, file };
    });
    filesHandedOff = true;
    res.json({ jobId: jobs[0].job.id, jobIds: jobs.map(({ job }) => job.id), status: jobs[0].job.status });

    for (const { job, controller, file } of jobs) {
      scheduleJob(job.id, controller, (signal) => processLocalVideoJob(job.id, {
        file,
        subtitleFile,
        manualTranscript,
        localTranscriptMode: normalizeLocalTranscriptMode(String(req.body?.localTranscriptMode ?? "")),
        taskPurpose: normalizeTaskPurpose(String(req.body?.taskPurpose ?? "")),
        speechLanguage: normalizeSpeechLanguage(String(req.body?.speechLanguage ?? "")),
        whisperModelPath: String(req.body?.whisperModelPath ?? "").trim(),
        apiConfig: parseClientApiConfig(req.body?.apiConfig),
        notes: String(req.body?.notes ?? "").trim()
      }, signal));
    }
  } catch (error) {
    if (!filesHandedOff) {
      await cleanupUploadedPaths(uploadedPaths);
    }
    const message = error instanceof Error ? error.message : "创建任务失败";
    res.status(500).json({ error: message });
  }
});

app.post("/api/jobs/url", async (req, res) => {
  try {
    const url = String(req.body?.url ?? "").trim();
    if (!url) {
      return res.status(400).json({ error: "请粘贴在线视频链接" });
    }

    const parsedUrl = parseHttpUrl(url);
    if (!parsedUrl) {
      return res.status(400).json({ error: "请提供 http 或 https 视频链接" });
    }

    const job = createJob("在线视频任务已加入队列");
    const controller = new AbortController();
    activeJobControllers.set(job.id, controller);
    res.json({ jobId: job.id, status: job.status });

    scheduleJob(job.id, controller, (signal) => processOnlineVideoJob(
      job.id,
      {
        url: parsedUrl.toString(),
        taskPurpose: normalizeTaskPurpose(String(req.body?.taskPurpose ?? "")),
        speechLanguage: normalizeSpeechLanguage(String(req.body?.speechLanguage ?? "")),
        whisperModelPath: String(req.body?.whisperModelPath ?? "").trim(),
        apiConfig: parseClientApiConfig(req.body?.apiConfig),
        notes: String(req.body?.notes ?? "").trim()
      },
      signal
    ));
  } catch (error) {
    const message = error instanceof Error ? error.message : "创建任务失败";
    res.status(500).json({ error: message });
  }
});

app.get("/api/jobs/:jobId", (req, res) => {
  const job = getJob(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: "任务不存在" });
  }
  return res.json(withCorrectedTranscript(job));
});

function withCorrectedTranscript(job: JobRecord): JobRecord {
  if (!job.result) return job;
  return {
    ...job,
    result: {
      ...job.result,
      video: availableVideo(job.result.video),
      transcript: capitalizeSentenceStarts(job.result.transcript),
      playbackCaptions: job.result.playbackCaptions
        ? capitalizeSentenceStarts(job.result.playbackCaptions) : undefined
    }
  };
}

app.post("/api/jobs/:jobId/retry", (req, res) => {
  const job = getJob(req.params.jobId);
  if (!job) return res.status(404).json({ error: "任务不存在" });
  if (lockedForBatchDeletion.has(job.id)) return res.status(409).json({ error: "任务正在删除，无法重试" });
  if (job.status !== "failed") return res.status(409).json({ error: "只有失败的任务可以重试" });
  if (!canRetryJob(job)) return res.status(409).json({ error: "原音视频文件或链接不可用，无法重试" });

  const video = job.result!.video;
  const controller = new AbortController();
  const processing = job.result?.processing;
  const taskPurpose = processing?.purpose ?? normalizeTaskPurpose(String(req.body?.taskPurpose ?? ""));
  const speechLanguage = processing?.speechLanguage ?? normalizeSpeechLanguage(String(req.body?.speechLanguage ?? ""));
  const whisperModelPath = String(req.body?.whisperModelPath ?? processing?.whisperModel ?? "").trim();
  const apiConfig = parseClientApiConfig(req.body?.apiConfig);
  const sourceName = job.sourceName ?? video.originalName;
  const storedPath = video.storedPath;

  activeJobControllers.set(job.id, controller);
  updateJob(job.id, { status: "queued", progress: 0, message: "重试任务已加入队列", error: null, sourceName });
  res.json({ jobId: job.id, status: "queued" });

  scheduleJob(job.id, controller, async (signal) => {
    if (storedPath) {
      if (!existsSync(storedPath)) throw new Error("原音视频文件已删除，无法重试");
      const file = { path: storedPath, originalname: video.originalName } as Express.Multer.File;
      const subtitleFile = video.subtitlePath && existsSync(video.subtitlePath)
        ? { path: video.subtitlePath, originalname: path.basename(video.subtitlePath) } as Express.Multer.File
        : undefined;
      await processLocalVideoJob(job.id, {
        file,
        subtitleFile,
        manualTranscript: "",
        localTranscriptMode: normalizeLocalTranscriptMode(String(req.body?.localTranscriptMode ?? "")),
        taskPurpose,
        speechLanguage,
        whisperModelPath,
        apiConfig,
        notes: ""
      }, signal);
    } else if (video.sourceUrl) {
      await processOnlineVideoJob(job.id, {
        url: video.sourceUrl,
        taskPurpose,
        speechLanguage,
        whisperModelPath,
        apiConfig,
        notes: ""
      }, signal);
    }
  });
});

function scheduleJob(jobId: string, controller: AbortController, run: (signal: AbortSignal) => Promise<void>) {
  void enqueueJob(async () => {
    if (controller.signal.aborted || !getJob(jobId)) return;
    await run(controller.signal);
  })
    .catch((error) => failUnhandledBackgroundJob(jobId, error))
    .finally(() => {
      if (activeJobControllers.get(jobId) === controller) activeJobControllers.delete(jobId);
      pendingJobFiles.delete(jobId);
    });
}

function canRetryJob(job: JobRecord): boolean {
  if (job.status !== "failed") return false;
  const video = job.result?.video;
  return Boolean(video?.sourceUrl || (video?.storedPath && existsSync(video.storedPath)));
}

app.post("/api/jobs/:jobId/cancel", async (req, res) => {
  const job = getJob(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: "任务不存在" });
  }
  const controller = activeJobControllers.get(job.id);
  if (!controller || job.status === "done" || job.status === "failed") {
    return res.status(409).json({ error: "任务当前不可取消" });
  }
  controller.abort();
  activeJobControllers.delete(job.id);
  if (job.status === "queued") {
    await cleanupUploadedPaths(pendingJobFiles.get(job.id) ?? []);
    pendingJobFiles.delete(job.id);
  }
  return res.json(
    updateJob(job.id, {
      status: "failed",
      message: "任务已取消，已完成的分段字幕会保留",
      error: "任务已取消"
    })
  );
});

app.delete("/api/jobs/:jobId", async (req, res) => {
  try {
    const job = getJob(req.params.jobId);
    if (!job) {
      return res.status(404).json({ error: "任务不存在" });
    }

    activeJobControllers.get(job.id)?.abort();
    activeJobControllers.delete(job.id);
    await cleanupGeneratedJobFiles(job);
    deleteJob(job.id);
    return res.json({ ok: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : "删除任务失败";
    return res.status(500).json({ error: message });
  }
});

app.patch("/api/jobs/:jobId/title", (req, res) => {
  const job = getJob(req.params.jobId);
  if (!job?.result) {
    return res.status(404).json({ error: "任务结果不存在" });
  }

  const title = String(req.body?.title ?? "").trim();
  if (!title) {
    return res.status(400).json({ error: "标题不能为空" });
  }

  const updated = updateJob(job.id, {
    result: {
      ...job.result,
      video: {
        ...job.result.video,
        originalName: title.slice(0, 180)
      }
    }
  });

  return res.json(withCorrectedTranscript(updated));
});

app.patch("/api/jobs/:jobId/transcript", (req, res) => {
  const job = getJob(req.params.jobId);
  if (!job?.result) {
    return res.status(404).json({ error: "任务结果不存在" });
  }

  const segments = req.body?.segments;
  if (!Array.isArray(segments)) {
    return res.status(400).json({ error: "请提供 segments 数组" });
  }

  const transcript = capitalizeSentenceStarts(job.result.transcript.map((segment, index) => {
    const patch = segments[index];
    return {
      ...segment,
      text: typeof patch?.text === "string" ? patch.text.trim() : segment.text
    };
  }));

  const updated = updateJob(job.id, {
    result: {
      ...job.result,
      transcript,
      playbackCaptions: job.result.playbackCaptions && formatSubtitleSegments(transcript)
    }
  });

  return res.json(withCorrectedTranscript(updated));
});

app.post("/api/jobs/:jobId/regroup-subtitles", (req, res) => {
  const job = getJob(req.params.jobId);
  if (!job?.result) {
    return res.status(404).json({ error: "任务结果不存在" });
  }
  const { result } = job;
  if (job.status !== "done" || result.processing?.purpose !== "subtitles" || !result.originalTranscript?.length) {
    return res.status(409).json({ error: "任务需要已完成的原始字幕才能重新分段" });
  }
  if (result.playbackCaptions) {
    return res.json(withCorrectedTranscript(job));
  }
  // A legacy job may contain user edits. Only rebuild an unedited transcript.
  const playbackCaptions = formatSubtitleSegments(result.originalTranscript);
  if (playbackCaptions.length !== result.transcript.length || playbackCaptions.some((cue, index) => {
    const saved = result.transcript[index];
    return cue.text !== saved.text || cue.start !== saved.start || cue.end !== saved.end;
  })) {
    return res.status(409).json({ error: "字幕与原始结果不同，重新分段可能覆盖已有编辑" });
  }
  return res.json(withCorrectedTranscript(updateJob(job.id, {
    result: { ...result, transcript: capitalizeSentenceStarts(groupSubtitleTranscript(result.originalTranscript)), playbackCaptions: capitalizeSentenceStarts(playbackCaptions) }
  })));
});

app.get("/api/jobs/:jobId/transcript.txt", (req, res) => {
  const rawJob = getJob(req.params.jobId);
  const job = rawJob && withCorrectedTranscript(rawJob);
  if (!job?.result) {
    return res.status(404).json({ error: "任务结果不存在" });
  }
  const filename = buildDownloadFilename(job.result.video.originalName, "txt");
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Content-Disposition", contentDisposition(filename));
  return res.send(segmentsToTxt(job.result.transcript));
});

app.get("/api/jobs/:jobId/transcript.srt", (req, res) => {
  const rawJob = getJob(req.params.jobId);
  const job = rawJob && withCorrectedTranscript(rawJob);
  if (!job?.result) {
    return res.status(404).json({ error: "任务结果不存在" });
  }
  const filename = buildDownloadFilename(job.result.video.originalName, "srt");
  res.setHeader("Content-Type", "application/x-subrip; charset=utf-8");
  res.setHeader("Content-Disposition", contentDisposition(filename));
  return res.send(segmentsToSrt(job.result.playbackCaptions ?? job.result.transcript));
});

app.get("/api/jobs/:jobId/notes.md", (req, res) => {
  const rawJob = getJob(req.params.jobId);
  const job = rawJob && withCorrectedTranscript(rawJob);
  if (!job?.result) {
    return res.status(404).json({ error: "任务结果不存在" });
  }

  const filename = buildDownloadFilename(job.result.video.originalName, "md");
  res.setHeader("Content-Type", "text/markdown; charset=utf-8");
  res.setHeader("Content-Disposition", contentDisposition(filename));
  return res.send(buildNotesMarkdown(job));
});

app.post("/api/jobs/:jobId/save-obsidian", async (req, res) => {
  try {
    const rawJob = getJob(req.params.jobId);
    const job = rawJob && withCorrectedTranscript(rawJob);
    if (!job?.result) {
      return res.status(404).json({ error: "任务结果不存在" });
    }

    const vaultPath = process.env.OBSIDIAN_VAULT_PATH?.trim();
    if (!vaultPath) {
      return res.status(400).json({ error: "请先在 .env 配置 OBSIDIAN_VAULT_PATH" });
    }

    const notesDir = String(req.body?.folder ?? process.env.OBSIDIAN_NOTES_DIR ?? "BiliNote").trim();
    const outputDir = path.join(path.resolve(vaultPath), sanitizeRelativePath(notesDir));
    const filename = buildMarkdownFilename(job);
    const outputPath = path.join(outputDir, filename);

    await mkdir(outputDir, { recursive: true });
    await writeFile(outputPath, buildNotesMarkdown(job), "utf8");

    return res.json({ ok: true, path: outputPath });
  } catch (error) {
    const message = error instanceof Error ? error.message : "保存到 Obsidian 失败";
    return res.status(500).json({ error: message });
  }
});

app.get("/api/jobs/:jobId/video", async (req, res) => {
  const job = getJob(req.params.jobId);
  const videoPath = job?.result?.video.storedPath;
  if (!videoPath) {
    return res.status(404).json({ error: "视频文件不存在" });
  }

  streamingJobs.set(res, job.id);
  res.once("close", () => streamingJobs.delete(res));
  try {
    const info = await stat(videoPath);
    const contentType = videoContentType(videoPath);
    const range = req.headers.range;

    if (!range) {
      res.setHeader("Content-Type", contentType);
      res.setHeader("Content-Length", info.size);
      res.setHeader("Accept-Ranges", "bytes");
      return createReadStream(videoPath).pipe(res);
    }

    const match = range.match(/bytes=(\d*)-(\d*)/);
    const start = match?.[1] ? Number(match[1]) : 0;
    const end = match?.[2] ? Number(match[2]) : info.size - 1;
    if (!match || start >= info.size || end >= info.size || start > end) {
      res.setHeader("Content-Range", `bytes */${info.size}`);
      return res.sendStatus(416);
    }

    res.status(206);
    res.setHeader("Content-Type", contentType);
    res.setHeader("Content-Length", end - start + 1);
    res.setHeader("Content-Range", `bytes ${start}-${end}/${info.size}`);
    res.setHeader("Accept-Ranges", "bytes");
    return createReadStream(videoPath, { start, end }).pipe(res);
  } catch {
    return res.status(404).json({ error: "视频文件不存在" });
  }
});

app.post("/api/summarize", async (req, res) => {
  try {
    const url = String(req.body?.url ?? "").trim();
    if (!url) {
      return res.status(400).json({ error: "请提供 Bilibili 视频链接" });
    }

    const video = await fetchVideoInfo(url);
    const subtitleResult = await fetchSubtitleLines(video);
    const transcript = buildTranscript(subtitleResult.lines);

    if (transcript.length === 0) {
      return res.json({
        status: "no_subtitle",
        message: "该视频暂未检测到可用字幕",
        video,
        transcript: [],
        debug: subtitleResult.debug
      });
    }

    if (!isTranscriptRelevantToTitle(video.title, transcript)) {
      return res.json({
        status: "no_subtitle",
        message:
          "检测到字幕内容与视频标题不匹配，可能是 B 站接口返回了错误字幕。已停止总结，避免生成错误内容。",
        video,
        transcript,
        debug: subtitleResult.debug
      });
    }

    const transcriptText = transcriptToText(transcript);
    const summary = await summarizeTranscript({
      title: video.title,
      duration: video.duration,
      transcript: transcriptText
    });

    return res.json({
      status: "ok",
      video,
      transcript,
      debug: subtitleResult.debug,
      summary
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "服务端处理失败";
    return res.status(500).json({ error: message });
  }
});

app.listen(port, () => {
  storage.start();
  console.log(`BiliNote AI server listening on http://localhost:${port}`);
});

async function processLocalVideoJob(
  jobId: string,
  input: {
    file?: Express.Multer.File;
    subtitleFile?: Express.Multer.File;
    manualTranscript: string;
    localTranscriptMode: "auto" | "whisper" | "subtitle";
    taskPurpose: TaskPurpose;
    speechLanguage: string;
    whisperModelPath: string;
    apiConfig?: ClientApiConfig;
    notes: string;
  },
  signal: AbortSignal
) {
  const originalName = input.file ? normalizeUploadFilename(input.file.originalname) : "手动 transcript";
  const storedPath = input.file?.path;
  const subtitlePath = input.subtitleFile?.path;
  let audioPath: string | undefined;
  let videoHash: string | undefined;
  let latestOriginalTranscript: TranscriptSegment[] = [];
  let latestTranscript: TranscriptSegment[] = [];
  let whisperModelPath: string | undefined;

  try {
    whisperModelPath = await resolveWhisperModelPath(input.whisperModelPath);
    throwIfAborted(signal);
    let originalTranscript = parsePlainTranscript(input.manualTranscript);
    let transcriptSource: "manual" | "subtitle" | "whisper" | "cache" =
      originalTranscript.length > 0 ? "manual" : "whisper";
    let processingDetail: string | undefined;

    if (input.file && originalTranscript.length === 0) {
      videoHash = await buildProcessingCacheKey(await hashFile(input.file.path), {
        ...input,
        whisperModelPath: whisperModelPath || defaultWhisperModelPath
      });
      const canReuseCache = input.localTranscriptMode === "auto" && !input.subtitleFile;
      const cached = canReuseCache ? await readProcessedVideoCache(videoHash) : undefined;
      if (cached) {
        updateJob(jobId, {
          status: "done",
          progress: 100,
          message: "已复用缓存结果",
          result: {
            video: {
              originalName,
              storedPath: path.resolve(input.file.path)
            },
            originalTranscript: cached.originalTranscript,
            transcript: cached.transcript,
            playbackCaptions: cached.playbackCaptions,
            summary: cached.summary,
            processing: cached.processing ?? {
              transcriptSource: "cache",
              label: "缓存结果",
              detail: "复用同一视频文件的历史处理结果"
            }
          }
        });
        return;
      }

      if (input.localTranscriptMode !== "whisper") {
        updateJob(jobId, {
          status: "transcribing",
          progress: 24,
          message: input.subtitleFile ? "正在读取上传的字幕文件" : "正在检测本地视频内封字幕"
        });

        const subtitleTranscript = await fetchLocalSubtitleTranscript(input.file, input.subtitleFile, jobId, signal);
        if (subtitleTranscript) {
          originalTranscript = subtitleTranscript.transcript;
          transcriptSource = "subtitle";
          processingDetail = subtitleTranscript.detail;
        } else if (input.localTranscriptMode === "subtitle") {
          throw new Error("未读取到可用字幕，请确认字幕文件格式或改用 Whisper 转写。");
        }
      }

      if (originalTranscript.length === 0) {
        transcriptSource = "whisper";

        updateJob(jobId, {
          status: "extracting_audio",
          progress: 35,
          message:
            input.localTranscriptMode === "whisper"
              ? "已按设置跳过字幕，正在提取音频"
              : "未检测到可用字幕，正在提取音频"
        });
        audioPath = await extractAudio(input.file.path, jobId, { signal });

        updateJob(jobId, {
          status: "transcribing",
          progress: 45,
          message: `正在使用本地 Whisper 转写${whisperModelPath ? `（${path.basename(whisperModelPath)}）` : ""}`
        });
        const reportProgress = createWhisperProgressReporter(
          jobId,
          45,
          input.taskPurpose === "subtitles" ? 98 : 64,
          `正在转写${input.speechLanguage === "auto" ? "（自动检测语言）" : `（语言：${input.speechLanguage}）`}`
        );
        originalTranscript = await transcribeAudio(audioPath, jobId, {
          modelPath: whisperModelPath,
          signal,
          language: input.speechLanguage,
          speechDetection: true,
          onProgress: reportProgress,
          onPartial: (segments) => {
            latestOriginalTranscript = segments;
            latestTranscript = input.taskPurpose === "subtitles" ? groupSubtitleTranscript(segments) : mergeTranscriptSegments(segments);
            updateJob(jobId, {
              result: buildLocalPartialResult({
                originalName,
                storedPath,
                subtitlePath,
                audioPath,
                originalTranscript: latestOriginalTranscript,
                transcript: latestTranscript,
                purpose: input.taskPurpose,
                speechLanguage: input.speechLanguage,
                whisperModelPath
              })
            });
          }
        });
        processingDetail =
          input.localTranscriptMode === "whisper"
            ? "用户选择跳过字幕，直接使用 whisper.cpp 转写"
            : "未找到可用本地字幕，已回退为音轨转写";
      }
    }

    if (originalTranscript.length === 0) {
      throw new Error("未获得 transcript，请检查视频音频或粘贴 transcript 后重试。");
    }

    originalTranscript = capitalizeSentenceStarts(originalTranscript);
    latestOriginalTranscript = originalTranscript;
    let transcript = input.taskPurpose === "subtitles" ? groupSubtitleTranscript(originalTranscript) : mergeTranscriptSegments(originalTranscript);
    latestTranscript = transcript;

    if (input.taskPurpose === "subtitles") {
      const result: JobResult = {
        video: {
          originalName,
          storedPath: storedPath ? path.resolve(storedPath) : undefined,
          subtitlePath: subtitlePath ? path.resolve(subtitlePath) : undefined,
          audioPath: audioPath ? path.resolve(audioPath) : undefined
        },
        originalTranscript,
        transcript,
        playbackCaptions: formatSubtitleSegments(originalTranscript),
        processing: {
          transcriptSource,
          label: transcriptSource === "subtitle" ? "本地字幕" : transcriptSource === "manual" ? "手动 transcript" : "影视字幕转写",
          detail: processingDetail ?? "字幕模式仅生成带时间轴的字幕，不调用大模型生成笔记或思维导图",
          whisperModel: transcriptSource === "whisper" ? whisperModelPath : undefined,
          purpose: input.taskPurpose,
          speechLanguage: input.speechLanguage
        }
      };
      updateJob(jobId, { status: "done", progress: 100, message: "字幕生成完成", result });
      if (videoHash) {
        await writeProcessedVideoCache(videoHash, {
          originalTranscript,
          transcript,
          playbackCaptions: result.playbackCaptions,
          processing: result.processing
        });
      }
      return;
    }

    updateJob(jobId, {
      status: "summarizing",
      progress: 65,
      message: "正在校正转录文本"
    });

    transcript = await correctTranscriptSegments({
      title: originalName,
      segments: transcript,
      signal,
      apiConfig: input.apiConfig
    });

    updateJob(jobId, {
      status: "summarizing",
      progress: 78,
      message: "正在生成知识总结"
    });

    const transcriptText = transcriptSegmentsToText(transcript);
    const summary = await summarizeKnowledgeTranscript({
      title: originalName,
      transcript: transcriptText,
      userNotes: input.notes,
      signal,
      apiConfig: input.apiConfig
    });

    const result = {
      video: {
        originalName,
        storedPath: storedPath ? path.resolve(storedPath) : undefined,
        subtitlePath: subtitlePath ? path.resolve(subtitlePath) : undefined,
        audioPath: audioPath ? path.resolve(audioPath) : undefined
      },
      originalTranscript,
      transcript,
      summary,
      processing: {
        transcriptSource,
        label:
          transcriptSource === "manual"
            ? "手动 transcript"
            : transcriptSource === "subtitle"
              ? "本地字幕"
              : "本地 Whisper 转写",
        detail:
          processingDetail ??
          (transcriptSource === "manual"
            ? "使用用户粘贴的 transcript，跳过音频转写"
            : transcriptSource === "subtitle"
              ? "使用本地字幕，跳过音频转写"
              : "从视频音轨提取音频后使用 whisper.cpp 转写"),
        whisperModel: transcriptSource === "whisper" ? whisperModelPath : undefined,
        purpose: input.taskPurpose,
        speechLanguage: input.speechLanguage
      }
    };

    updateJob(jobId, {
      status: "done",
      progress: 100,
      message: "处理完成",
      result
    });

    if (videoHash) {
      await writeProcessedVideoCache(videoHash, {
        originalTranscript,
        transcript,
        summary,
        processing: {
          transcriptSource,
          label:
            transcriptSource === "manual"
              ? "手动 transcript"
              : transcriptSource === "subtitle"
                ? "本地字幕"
                : "本地 Whisper 转写",
          detail:
            processingDetail ??
            (transcriptSource === "manual"
              ? "使用用户粘贴的 transcript，跳过音频转写"
              : transcriptSource === "subtitle"
                ? "使用本地字幕，跳过音频转写"
                : "从视频音轨提取音频后使用 whisper.cpp 转写"),
          whisperModel: transcriptSource === "whisper" ? whisperModelPath : undefined,
          purpose: input.taskPurpose,
          speechLanguage: input.speechLanguage
        }
      });
    }
  } catch (error) {
    if (!getJob(jobId)) {
      return;
    }
    const wasCancelled = signal.aborted;
    updateJob(jobId, {
      status: "failed",
      progress: wasCancelled ? getJob(jobId)?.progress ?? 0 : 100,
      message: wasCancelled ? "任务已取消，已完成的分段字幕会保留" : "处理失败",
      error: wasCancelled ? "任务已取消" : error instanceof Error ? error.message : "处理失败",
      result: {
        video: {
          originalName,
          storedPath: storedPath ? path.resolve(storedPath) : undefined,
          subtitlePath: subtitlePath ? path.resolve(subtitlePath) : undefined,
          audioPath: audioPath ? path.resolve(audioPath) : undefined
        },
        originalTranscript: latestOriginalTranscript.length > 0
          ? latestOriginalTranscript
          : input.manualTranscript ? parsePlainTranscript(input.manualTranscript) : [],
        transcript: latestTranscript.length > 0
          ? latestTranscript
          : input.manualTranscript ? mergeTranscriptSegments(parsePlainTranscript(input.manualTranscript)) : [],
        processing: {
          transcriptSource: "whisper",
          label: input.taskPurpose === "subtitles" ? "影视字幕转写" : "本地 Whisper 转写",
          purpose: input.taskPurpose,
          speechLanguage: input.speechLanguage,
          whisperModel: whisperModelPath
        }
      }
    });
  }
}

async function processOnlineVideoJob(
  jobId: string,
  input: {
    url: string;
    taskPurpose: TaskPurpose;
    speechLanguage: string;
    whisperModelPath: string;
    apiConfig?: ClientApiConfig;
    notes: string;
  },
  signal: AbortSignal
) {
  let metadata: OnlineVideoMetadata = { title: onlineFilenameFromUrl(input.url) };
  let audioPath: string | undefined;
  let latestOriginalTranscript: TranscriptSegment[] = [];
  let latestTranscript: TranscriptSegment[] = [];
  let whisperModelPath: string | undefined;

  try {
    metadata = await resolveOnlineVideoMetadata(input.url);
    whisperModelPath = await resolveWhisperModelPath(input.whisperModelPath);
    throwIfAborted(signal);
    updateJob(jobId, {
      status: "transcribing",
      progress: 18,
      message: "正在优先检测在线视频字幕"
    });

    const subtitleTranscript = await fetchOnlineSubtitleTranscript(input.url, jobId, metadata.title, signal);
    let originalTranscript = subtitleTranscript?.transcript ?? [];
    let transcriptSource: "subtitle" | "whisper" = subtitleTranscript ? "subtitle" : "whisper";

    if (originalTranscript.length === 0) {
      updateJob(jobId, {
        status: "extracting_audio",
        progress: 24,
        message: "正在读取在线视频音频"
      });

      if (metadata.audioUrl) {
        audioPath = await extractAudioFromUrl(metadata.audioUrl, jobId, metadata.pageUrl ?? input.url, { signal });
      } else if (isDirectVideoUrl(input.url)) {
        audioPath = await extractAudioFromUrl(input.url, jobId, undefined, { signal, preserveTimeline: true });
      } else {
        audioPath = await downloadAudioFromOnlineVideo(input.url, jobId, { signal });
      }

      updateJob(jobId, {
        status: "transcribing",
        progress: 45,
        message: `正在使用本地 Whisper 转写在线视频音频${whisperModelPath ? `（${path.basename(whisperModelPath)}）` : ""}`
      });

      originalTranscript = await transcribeAudio(audioPath, jobId, {
        modelPath: whisperModelPath,
        signal,
        language: input.speechLanguage,
        speechDetection: true,
        onProgress: createWhisperProgressReporter(
          jobId,
          45,
          input.taskPurpose === "subtitles" ? 98 : 64,
          `正在转写在线视频音频${input.speechLanguage === "auto" ? "（自动检测语言）" : `（语言：${input.speechLanguage}）`}`
        ),
        onPartial: (segments) => {
          latestOriginalTranscript = segments;
          latestTranscript = input.taskPurpose === "subtitles" ? groupSubtitleTranscript(segments) : mergeTranscriptSegments(segments);
          const current = getJob(jobId);
          updateJob(jobId, {
            result: {
              video: {
                originalName: metadata.title,
                sourceUrl: input.url,
                playbackUrl: metadata.playbackUrl,
                embedUrl: metadata.embedUrl,
                audioPath: audioPath ? path.resolve(audioPath) : undefined
              },
              originalTranscript: latestOriginalTranscript,
              transcript: latestTranscript,
              playbackCaptions: input.taskPurpose === "subtitles" ? formatSubtitleSegments(segments) : undefined,
              processing: current?.result?.processing ?? {
                transcriptSource: "whisper",
                label: input.taskPurpose === "subtitles" ? "影视字幕转写" : "本地 Whisper 转写",
                purpose: input.taskPurpose,
                speechLanguage: input.speechLanguage,
                whisperModel: whisperModelPath
              }
            }
          });
        }
      });
      transcriptSource = "whisper";
    }

    if (originalTranscript.length === 0) {
      throw new Error("未获得 transcript，请检查该在线视频是否包含可读取音轨。");
    }

    originalTranscript = capitalizeSentenceStarts(originalTranscript);
    latestOriginalTranscript = originalTranscript;
    let transcript = input.taskPurpose === "subtitles" ? groupSubtitleTranscript(originalTranscript) : mergeTranscriptSegments(originalTranscript);
    latestTranscript = transcript;

    if (input.taskPurpose === "subtitles") {
      updateJob(jobId, {
        status: "done",
        progress: 100,
        message: "字幕生成完成",
        result: {
          video: {
            originalName: metadata.title,
            sourceUrl: input.url,
            playbackUrl: metadata.playbackUrl,
            embedUrl: metadata.embedUrl,
            audioPath: audioPath ? path.resolve(audioPath) : undefined
          },
          originalTranscript,
          transcript,
          playbackCaptions: formatSubtitleSegments(originalTranscript),
          processing: {
            transcriptSource,
            label: transcriptSource === "subtitle" ? "在线视频字幕" : "影视字幕转写",
            detail: "字幕模式仅生成带时间轴的字幕，不调用大模型生成笔记或思维导图",
            whisperModel: transcriptSource === "whisper" ? whisperModelPath : undefined,
            purpose: input.taskPurpose,
            speechLanguage: input.speechLanguage
          }
        }
      });
      return;
    }

    updateJob(jobId, {
      status: "summarizing",
      progress: 65,
      message: "正在校正转录文本"
    });

    transcript = await correctTranscriptSegments({
      title: metadata.title,
      segments: transcript,
      signal,
      apiConfig: input.apiConfig
    });

    updateJob(jobId, {
      status: "summarizing",
      progress: 78,
      message: "正在生成知识总结"
    });

    const transcriptText = transcriptSegmentsToText(transcript);
    const summary = await summarizeKnowledgeTranscript({
      title: metadata.title,
      transcript: transcriptText,
      userNotes: input.notes,
      signal,
      apiConfig: input.apiConfig
    });

    updateJob(jobId, {
      status: "done",
      progress: 100,
      message: "处理完成",
      result: {
        video: {
          originalName: metadata.title,
          sourceUrl: input.url,
          playbackUrl: metadata.playbackUrl,
          embedUrl: metadata.embedUrl,
          audioPath: audioPath ? path.resolve(audioPath) : undefined
        },
        originalTranscript,
        transcript,
        summary,
        processing: {
          transcriptSource,
          label: transcriptSource === "subtitle" ? "在线视频字幕" : "本地 Whisper 转写",
          detail:
            transcriptSource === "subtitle"
              ? `优先使用可提取字幕${subtitleTranscript?.source ? `：${subtitleTranscript.source}` : ""}`
              : "未找到可用字幕，已回退为音轨转写",
          whisperModel: transcriptSource === "whisper" ? whisperModelPath : undefined,
          purpose: input.taskPurpose,
          speechLanguage: input.speechLanguage
        }
      }
    });
  } catch (error) {
    if (!getJob(jobId)) {
      return;
    }
    const wasCancelled = signal.aborted;
    updateJob(jobId, {
      status: "failed",
      progress: wasCancelled ? getJob(jobId)?.progress ?? 0 : 100,
      message: wasCancelled ? "任务已取消，已完成的分段字幕会保留" : "处理失败",
      error: wasCancelled ? "任务已取消" : buildOnlineVideoError(error),
      result: {
        video: {
          originalName: metadata.title,
          sourceUrl: input.url,
          playbackUrl: metadata.playbackUrl,
          embedUrl: metadata.embedUrl,
          audioPath: audioPath ? path.resolve(audioPath) : undefined
        },
        originalTranscript: latestOriginalTranscript,
        transcript: latestTranscript,
        processing: {
          transcriptSource: "whisper",
          label: input.taskPurpose === "subtitles" ? "影视字幕转写" : "本地 Whisper 转写",
          purpose: input.taskPurpose,
          speechLanguage: input.speechLanguage,
          whisperModel: whisperModelPath
        }
      }
    });
  }
}

function normalizeUploadFilename(filename: string): string {
  try {
    const repaired = Buffer.from(filename, "latin1").toString("utf8");
    if (looksLikeMojibake(filename) && !looksLikeMojibake(repaired)) {
      return repaired;
    }
  } catch {
    // Keep original below.
  }
  return filename;
}

interface SystemDependencyStatus {
  platform: NodeJS.Platform;
  canInstall: boolean;
  installManager: "homebrew" | "manual";
  allRequiredInstalled: boolean;
  dependencies: Array<{
    id: "ffmpeg" | "yt-dlp" | "whisper-cli" | "whisper-model";
    label: string;
    installed: boolean;
    required: boolean;
    detail: string;
  }>;
}

async function getSystemDependencyStatus(): Promise<SystemDependencyStatus> {
  const hasBrew = await commandExists("brew");
  const whisperBin = process.env.WHISPER_BIN_PATH || "whisper-cli";
  const modelPath = defaultWhisperModelPath;
  const dependencies: SystemDependencyStatus["dependencies"] = [
    {
      id: "ffmpeg",
      label: "ffmpeg",
      installed: await commandExists("ffmpeg"),
      required: true,
      detail: "用于抽取音频和读取本地视频内封字幕"
    },
    {
      id: "yt-dlp",
      label: "yt-dlp",
      installed: await commandExists(process.env.ONLINE_VIDEO_DOWNLOADER_BIN_PATH || "yt-dlp"),
      required: false,
      detail: "用于处理 YouTube、Bilibili 等在线视频链接"
    },
    {
      id: "whisper-cli",
      label: "whisper-cli",
      installed: await executableExists(whisperBin),
      required: true,
      detail: "用于本地语音转文字；macOS 可通过 brew install whisper-cpp 安装"
    },
    {
      id: "whisper-model",
      label: path.basename(modelPath),
      installed: await fileExists(modelPath),
      required: true,
      detail: "Whisper 模型文件；可在设置中的语音转文字模型处安装"
    }
  ];
  const allRequiredInstalled = dependencies.every((item) => !item.required || item.installed);

  return {
    platform: process.platform,
    canInstall: process.platform === "darwin" && hasBrew,
    installManager: process.platform === "darwin" && hasBrew ? "homebrew" : "manual",
    allRequiredInstalled,
    dependencies
  };
}

async function executableExists(command: string): Promise<boolean> {
  if (command.includes("/") || path.isAbsolute(command)) {
    return fileExists(command);
  }
  return commandExists(command);
}

async function commandExists(command: string): Promise<boolean> {
  try {
    await execFileAsync(process.platform === "win32" ? "where" : "which", [command]);
    return true;
  } catch {
    return false;
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function looksLikeMojibake(value: string): boolean {
  return /[ÃÂâæåçèéäöü¢£¤¥¦§¨©®¼½¾]/.test(value);
}

function buildDownloadFilename(originalName: string, extension: "txt" | "srt" | "md") {
  const base = path.basename(originalName, path.extname(originalName)) || "transcript";
  return extension === "md" ? `${base}.notes.md` : `${base}.transcript.${extension}`;
}

function contentDisposition(filename: string) {
  return `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

function buildNotesMarkdown(job: JobRecord): string {
  const result = job.result;
  if (!result) {
    return "";
  }

  const video = result.video;
  const summary = result.summary;
  const lines: Array<string | undefined> = [
    "---",
    `title: ${yamlString(video.originalName)}`,
    `created: ${job.createdAt}`,
    `source: ${yamlString(video.sourceUrl ?? "")}`,
    "tags:",
    "  - BiliNote",
    "---",
    "",
    `# ${video.originalName}`,
    "",
    `- 创建时间：${job.createdAt}`,
    video.sourceUrl ? `- 视频链接：${video.sourceUrl}` : undefined,
    `- 转录段落：${result.transcript.length}`,
    "",
    ...summaryMarkdown(summary),
    "",
    "## 转录",
    "",
    ...result.transcript.map((segment) => `- [${segment.timestamp}] ${segment.text}`)
  ];

  return `${lines.filter((line): line is string => line !== undefined).join("\n")}\n`;
}

function summaryMarkdown(summary?: KnowledgeSummary): string[] {
  if (!summary) {
    return ["## 笔记", "", "暂无总结内容。"];
  }

  return [
    "## 概览",
    "",
    summary.overview || "暂无概览。",
    "",
    "## 核心结论",
    "",
    ...markdownList(summary.coreConclusions),
    "",
    "## 知识点",
    "",
    ...summary.knowledgeTree.flatMap((item) => [
      `### ${item.topic || "未命名知识点"}`,
      "",
      ...markdownList(item.points),
      ""
    ]),
    "## 逻辑脉络",
    "",
    ...summary.logicFlow.map((item) => `- **${item.title || "Step"}**：${item.explanation}`),
    "",
    "## 时间轴",
    "",
    ...summary.timelineNotes.map((item) => `- [${item.timestamp || "--:--"}] ${item.note}`),
    "",
    "## 思维导图",
    "",
    ...mindMapMarkdown(summary.mindMap ?? []),
    "",
    "## 术语",
    "",
    ...summary.terms.map((item) => `- **${item.term}**：${item.definition}`),
    "",
    "## 复习问题",
    "",
    ...markdownList(summary.reviewQuestions)
  ];
}

function mindMapMarkdown(nodes: NonNullable<KnowledgeSummary["mindMap"]>, depth = 0): string[] {
  if (nodes.length === 0) {
    return depth === 0 ? ["暂无思维导图内容。"] : [];
  }

  return nodes.flatMap((node) => {
    const indent = "  ".repeat(depth);
    const timestamp = node.timestamp ? `[${node.timestamp}] ` : "";
    const summary = node.summary ? `：${node.summary}` : "";
    return [
      `${indent}- ${timestamp}${node.title}${summary}`,
      ...mindMapMarkdown(node.children ?? [], depth + 1)
    ];
  });
}

function markdownList(items: string[]): string[] {
  return items.length > 0 ? items.map((item) => `- ${item}`) : ["暂无内容。"];
}

function buildMarkdownFilename(job: JobRecord): string {
  const date = job.createdAt.slice(0, 10);
  const title = sanitizePathSegment(job.result?.video.originalName ?? "BiliNote");
  return `${date} ${title}.md`;
}

function sanitizeRelativePath(value: string): string {
  return value
    .split(/[\\/]+/)
    .map((segment) => sanitizePathSegment(segment))
    .filter(Boolean)
    .join(path.sep);
}

function sanitizePathSegment(value: string): string {
  return value
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

interface ProcessedVideoCache {
  originalTranscript: TranscriptSegment[];
  transcript: TranscriptSegment[];
  playbackCaptions?: TranscriptSegment[];
  summary?: Awaited<ReturnType<typeof summarizeKnowledgeTranscript>>;
  processing?: JobResult["processing"];
}

interface OnlineVideoMetadata {
  title: string;
  playbackUrl?: string;
  embedUrl?: string;
  audioUrl?: string;
  pageUrl?: string;
}

async function hashFile(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return hash.digest("hex");
}

async function readProcessedVideoCache(hash: string): Promise<ProcessedVideoCache | undefined> {
  try {
    const raw = await readFile(processedVideoCachePath(hash), "utf8");
    const parsed = JSON.parse(raw) as ProcessedVideoCache;
    if (Array.isArray(parsed.transcript) && parsed.transcript.length > 0) {
      return parsed;
    }
  } catch {
    // Cache misses and stale cache files both fall through to normal processing.
  }
  return undefined;
}

async function writeProcessedVideoCache(hash: string, cache: ProcessedVideoCache) {
  await writeFile(
    processedVideoCachePath(hash),
    JSON.stringify(
      {
        version: 1,
        updatedAt: new Date().toISOString(),
        ...cache
      },
      null,
      2
    )
  );
}

function processedVideoCachePath(hash: string) {
  return path.join(processedCacheDir, `${hash}.json`);
}

function throwIfAborted(signal: AbortSignal) {
  if (signal.aborted) {
    throw new Error("任务已取消");
  }
}

async function cleanupGeneratedJobFiles(job: JobRecord) {
  const knownPaths = new Set<string>();
  for (const filePath of pendingJobFiles.get(job.id) ?? []) {
    knownPaths.add(filePath);
  }
  const video = job.result?.video;
  if (video?.storedPath) {
    knownPaths.add(video.storedPath);
  }
  if (video?.audioPath) {
    knownPaths.add(video.audioPath);
  }
  if (video?.subtitlePath) {
    knownPaths.add(video.subtitlePath);
  }

  for (const dir of [audioOutputDir, transcriptOutputDir, subtitleOutputDir]) {
    try {
      const files = await readdir(dir);
      for (const filename of files) {
        if (filename.startsWith(`${job.id}.`)) {
          knownPaths.add(path.join(dir, filename));
        }
      }
    } catch {
      // Missing directories do not need cleanup.
    }
  }

  if (video?.storedPath) {
    try {
      const hash = await hashFile(video.storedPath);
      knownPaths.add(processedVideoCachePath(hash));
      const cachedFiles = await readdir(processedCacheDir);
      for (const filename of cachedFiles) {
        if (filename.startsWith(`${hash}-`) && filename.endsWith(".json")) {
          knownPaths.add(path.join(processedCacheDir, filename));
        }
      }
    } catch {
      // The uploaded file may already be gone.
    }
  }

  await Promise.all([...knownPaths].map((filePath) => safeRemove(filePath)));
  pendingJobFiles.delete(job.id);
}

async function cleanupUploadedPaths(filePaths: string[]) {
  await Promise.allSettled(filePaths.map((filePath) => safeRemove(filePath)));
}

function failUnhandledBackgroundJob(jobId: string, error: unknown) {
  const job = getJob(jobId);
  if (!job || job.status === "done" || job.status === "failed") {
    return;
  }
  updateJob(jobId, {
    status: "failed",
    progress: 100,
    message: "处理失败",
    error: error instanceof Error ? error.message : "后台任务意外终止"
  });
}

async function safeRemove(filePath: string) {
  const resolved = path.resolve(filePath);
  const allowedRoots = [path.resolve(videoUploadDir), audioOutputDir, transcriptOutputDir, subtitleOutputDir, processedCacheDir];
  if (!allowedRoots.some((root) => resolved === root || resolved.startsWith(`${root}${path.sep}`))) {
    return;
  }

  await rm(resolved, { force: true, recursive: true });
}

function normalizeLocalTranscriptMode(value: string): "auto" | "whisper" | "subtitle" {
  if (value === "whisper" || value === "subtitle") {
    return value;
  }
  return "auto";
}

function normalizeTaskPurpose(value: string): TaskPurpose {
  return value === "subtitles" ? "subtitles" : "knowledge";
}

function normalizeSpeechLanguage(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (normalized === "auto") {
    return normalized;
  }
  return /^[a-z]{2,3}(?:-[a-z]{2})?$/.test(normalized) ? normalized : "auto";
}

async function buildProcessingCacheKey(
  videoHash: string,
  input: {
    taskPurpose: TaskPurpose;
    speechLanguage: string;
    whisperModelPath: string;
    localTranscriptMode: string;
    notes: string;
    apiConfig?: ClientApiConfig;
  }
) {
  const modelPath = path.resolve(input.whisperModelPath || defaultWhisperModelPath);
  const modelFingerprint = await fileCacheFingerprint(modelPath);
  const vadModelPath = path.resolve(
    process.env.WHISPER_VAD_MODEL_PATH || path.join(whisperModelsDir, "ggml-silero-v6.2.0.bin")
  );
  const vadModelFingerprint =
    path.basename(vadModelPath) === "ggml-silero-v6.2.0.bin"
      ? "silero-v6.2.0:2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987"
      : await fileCacheFingerprint(vadModelPath);
  const settingsHash = createHash("sha256")
    .update(
      JSON.stringify({
        version: 5,
        videoHash,
        purpose: input.taskPurpose,
        subtitleLayoutVersion: input.taskPurpose === "subtitles" ? 1 : undefined,
        language: input.speechLanguage,
        model: modelFingerprint,
        transcriptMode: input.localTranscriptMode,
        notes: input.notes,
        summaryProvider: input.apiConfig?.provider,
        summaryBaseUrl: input.apiConfig?.baseURL,
        summaryModel: input.apiConfig?.model,
        whisperPipeline: {
          version: 4,
          vadModel: vadModelFingerprint,
          vadThreshold: process.env.WHISPER_VAD_THRESHOLD || "0.4",
          vadMinSpeechMs: process.env.WHISPER_VAD_MIN_SPEECH_MS || "120",
          vadMinSilenceMs: process.env.WHISPER_VAD_MIN_SILENCE_MS || "350",
          vadMaxSpeechSeconds: process.env.WHISPER_VAD_MAX_SPEECH_SECONDS || "30",
          vadSpeechPadMs: process.env.WHISPER_VAD_SPEECH_PAD_MS || "250",
          vadSamplesOverlap: process.env.WHISPER_VAD_SAMPLES_OVERLAP || "0.1",
          vadMergeGapSeconds: process.env.WHISPER_VAD_MERGE_GAP_SECONDS || "0.8",
          vadMaxWindowSeconds: process.env.WHISPER_VAD_MAX_WINDOW_SECONDS || "30",
          vadSeparatorSeconds: process.env.WHISPER_VAD_SEPARATOR_SECONDS || "1.5",
          vadRetrySeparatorSeconds: process.env.WHISPER_VAD_RETRY_SEPARATOR_SECONDS || "3",
          vadWindowsPerBatch: process.env.WHISPER_VAD_WINDOWS_PER_BATCH || "64",
          chunkOverlapSeconds: process.env.WHISPER_SUBTITLE_CHUNK_OVERLAP_SECONDS || "1.5",
          chunkSeconds: process.env.WHISPER_CHUNK_SECONDS || "900"
        }
      })
    )
    .digest("hex");
  return `${videoHash}-${settingsHash}`;
}

async function fileCacheFingerprint(filePath: string): Promise<string> {
  try {
    const info = await stat(filePath);
    return `${filePath}:${info.size}:${Math.round(info.mtimeMs)}`;
  } catch {
    return `${filePath}:missing`;
  }
}

function createWhisperProgressReporter(
  jobId: string,
  start: number,
  end: number,
  message: string
) {
  let lastProgress = start - 2;
  return (whisperProgress: number) => {
    const progress = Math.min(end, Math.round(start + ((end - start) * whisperProgress) / 100));
    if (progress < lastProgress + 2 && progress < end) {
      return;
    }
    const job = getJob(jobId);
    if (!job || job.status === "done" || job.status === "failed") {
      return;
    }
    lastProgress = progress;
    updateJob(jobId, { status: "transcribing", progress, message });
  };
}

function buildLocalPartialResult(input: {
  originalName: string;
  storedPath: string | undefined;
  subtitlePath: string | undefined;
  audioPath: string | undefined;
  originalTranscript: TranscriptSegment[];
  transcript: TranscriptSegment[];
  purpose: TaskPurpose;
  speechLanguage: string;
  whisperModelPath: string | undefined;
}): JobResult {
  return {
    video: {
      originalName: input.originalName,
      storedPath: input.storedPath ? path.resolve(input.storedPath) : undefined,
      subtitlePath: input.subtitlePath ? path.resolve(input.subtitlePath) : undefined,
      audioPath: input.audioPath ? path.resolve(input.audioPath) : undefined
    },
    originalTranscript: input.originalTranscript,
    transcript: input.transcript,
    playbackCaptions: input.purpose === "subtitles" ? formatSubtitleSegments(input.originalTranscript) : undefined,
    processing: {
      transcriptSource: "whisper",
      label: input.purpose === "subtitles" ? "影视字幕转写" : "本地 Whisper 转写",
      detail: "长音频分段检查点，已保留当前完成的字幕片段",
      purpose: input.purpose,
      speechLanguage: input.speechLanguage,
      whisperModel: input.whisperModelPath
    }
  };
}

function parseClientApiConfig(value: unknown): ClientApiConfig | undefined {
  const parsed = typeof value === "string" ? safeJsonParse(value) : value;
  if (!parsed || typeof parsed !== "object") {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  const apiKey = typeof record.apiKey === "string" ? record.apiKey.trim() : "";
  if (!apiKey) {
    return undefined;
  }
  const provider = record.provider === "deepseek" || record.provider === "compatible" ? record.provider : "openai";
  return {
    provider,
    apiKey,
    baseURL: typeof record.baseURL === "string" ? record.baseURL.trim() : undefined,
    model: typeof record.model === "string" ? record.model.trim() : undefined
  };
}

function safeJsonParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

async function fetchLocalSubtitleTranscript(
  videoFile: Express.Multer.File,
  subtitleFile: Express.Multer.File | undefined,
  jobId: string,
  signal: AbortSignal
): Promise<{ transcript: TranscriptSegment[]; detail: string } | undefined> {
  throwIfAborted(signal);
  if (subtitleFile) {
    const transcript = parseSubtitleText(await readFile(subtitleFile.path, "utf8"));
    if (transcript.length > 0) {
      return {
        transcript,
        detail: `使用上传的外挂字幕：${normalizeUploadFilename(subtitleFile.originalname)}`
      };
    }
  }

  const embeddedSubtitlePath = await extractEmbeddedSubtitle(videoFile.path, jobId, { signal });
  if (!embeddedSubtitlePath) {
    return undefined;
  }

  const transcript = parseSubtitleText(await readFile(embeddedSubtitlePath, "utf8"));
  if (transcript.length === 0) {
    return undefined;
  }

  return {
    transcript,
    detail: "使用视频内封字幕，跳过音频转写"
  };
}

async function listWhisperModels() {
  let installedFiles: string[] = [];
  try {
    installedFiles = (await readdir(whisperModelsDir)).filter((filename) => /^ggml-.+\.bin$/i.test(filename));
  } catch {
    installedFiles = [];
  }

  const installed = new Set(installedFiles);
  return whisperModelCandidates.map((candidate) => {
    const modelPath = path.join(whisperModelsDir, candidate.filename);
    return {
      ...candidate,
      modelPath,
      installed: installed.has(candidate.filename)
    };
  });
}

async function resolveWhisperModelPath(requestedPath: string): Promise<string | undefined> {
  const requested = requestedPath.trim();
  if (!requested) {
    return undefined;
  }

  const models = await listWhisperModels();
  const match = models.find(
    (model) => model.modelPath === requested || path.basename(model.modelPath) === path.basename(requested)
  );
  if (!match?.installed) {
    return undefined;
  }
  return match.modelPath;
}

async function fetchOnlineSubtitleTranscript(
  url: string,
  jobId: string,
  title: string,
  signal: AbortSignal
): Promise<{ transcript: TranscriptSegment[]; source: string } | undefined> {
  throwIfAborted(signal);
  const bilibiliTranscript = await fetchBilibiliSubtitleTranscript(url, title);
  if (bilibiliTranscript) {
    return bilibiliTranscript;
  }

  if (isDirectVideoUrl(url)) {
    return undefined;
  }

  const subtitlePath = await downloadSubtitleFromOnlineVideo(url, jobId, { signal, title });
  if (!subtitlePath) {
    return undefined;
  }

  const transcript = parseSubtitleText(await readFile(subtitlePath, "utf8"));
  if (transcript.length === 0) {
    return undefined;
  }

  return {
    transcript,
    source: path.basename(subtitlePath)
  };
}

async function fetchBilibiliSubtitleTranscript(
  url: string,
  title: string
): Promise<{ transcript: TranscriptSegment[]; source: string } | undefined> {
  if (!/bilibili\.com|b23\.tv/i.test(url)) {
    return undefined;
  }

  try {
    const video = await fetchVideoInfo(url);
    const subtitleResult = await fetchSubtitleLines(video);
    const lines = buildTranscript(subtitleResult.lines);
    if (lines.length === 0 || !isTranscriptRelevantToTitle(title || video.title, lines)) {
      return undefined;
    }
    return {
      transcript: lines.map((line) => ({
        start: line.from,
        end: line.to,
        timestamp: line.timestamp,
        text: line.content
      })),
      source: "Bilibili 字幕接口"
    };
  } catch {
    return undefined;
  }
}

function parseHttpUrl(value: string): URL | undefined {
  try {
    const parsed = new URL(value);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed;
    }
  } catch {
    // Invalid URLs are handled by the caller.
  }
  return undefined;
}

async function resolveOnlineVideoMetadata(url: string): Promise<OnlineVideoMetadata> {
  const direct = isDirectVideoUrl(url);
  if (direct) {
    return {
      title: onlineFilenameFromUrl(url),
      playbackUrl: url,
      embedUrl: undefined,
      audioUrl: url,
      pageUrl: url
    };
  }

  const bilibiliEmbed = await resolveBilibiliEmbed(url);
  if (bilibiliEmbed) {
    return bilibiliEmbed;
  }

  const youtubeMetadata = await resolveYoutubeMetadata(url);
  if (youtubeMetadata) {
    return youtubeMetadata;
  }

  const embedUrl = buildGenericEmbedUrl(url);
  return {
    title: onlineFilenameFromUrl(url),
    playbackUrl: undefined,
    embedUrl,
    pageUrl: url
  };
}

async function resolveBilibiliEmbed(url: string): Promise<OnlineVideoMetadata | undefined> {
  if (!/bilibili\.com|b23\.tv/i.test(url)) {
    return undefined;
  }

  try {
    const video = await fetchVideoInfo(url);
    const audioUrl = await fetchBilibiliAudioUrl(video);
    const params = new URLSearchParams({
      bvid: video.bvid,
      cid: String(video.cid),
      page: "1",
      high_quality: "1",
      autoplay: "0"
    });
    return {
      title: video.title,
      embedUrl: `https://player.bilibili.com/player.html?${params.toString()}`,
      audioUrl,
      pageUrl: video.pageUrl
    };
  } catch {
    return {
      title: onlineFilenameFromUrl(url),
      embedUrl: buildGenericEmbedUrl(url),
      pageUrl: url
    };
  }
}

function buildGenericEmbedUrl(url: string): string | undefined {
  const youtubeId = extractYoutubeId(url);
  if (youtubeId) {
    return `https://www.youtube.com/embed/${youtubeId}`;
  }
  return undefined;
}

async function resolveYoutubeMetadata(url: string): Promise<OnlineVideoMetadata | undefined> {
  const youtubeId = extractYoutubeId(url);
  if (!youtubeId) {
    return undefined;
  }

  return {
    title: (await fetchYoutubeOEmbedTitle(url)) ?? onlineFilenameFromUrl(url),
    embedUrl: `https://www.youtube.com/embed/${youtubeId}`,
    pageUrl: url
  };
}

async function fetchYoutubeOEmbedTitle(url: string): Promise<string | undefined> {
  try {
    const oembedUrl = new URL("https://www.youtube.com/oembed");
    oembedUrl.searchParams.set("url", url);
    oembedUrl.searchParams.set("format", "json");
    const response = await fetch(oembedUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0",
        Accept: "application/json"
      }
    });
    if (!response.ok) {
      return undefined;
    }

    const payload = (await response.json()) as { title?: unknown };
    return typeof payload.title === "string" && payload.title.trim()
      ? payload.title.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

function extractYoutubeId(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (/youtu\.be$/i.test(parsed.hostname)) {
      return parsed.pathname.split("/").filter(Boolean)[0];
    }
    if (/youtube\.com$/i.test(parsed.hostname) || /youtube\.com$/i.test(parsed.hostname.replace(/^www\./, ""))) {
      const pathParts = parsed.pathname.split("/").filter(Boolean);
      if (pathParts[0] === "shorts" || pathParts[0] === "embed" || pathParts[0] === "live") {
        return pathParts[1];
      }
      return parsed.searchParams.get("v") ?? undefined;
    }
  } catch {
    // Keep the original URL as the source of truth.
  }
  return undefined;
}

function onlineFilenameFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const basename = decodeURIComponent(path.basename(parsed.pathname));
    return basename && basename !== "/" ? basename : parsed.hostname;
  } catch {
    return "在线视频";
  }
}

function buildOnlineVideoError(error: unknown): string {
  const message = error instanceof Error ? error.message : "处理失败";
  if (/yt-dlp|ENOENT/i.test(message)) {
    return "无法从该网页读取音频。请安装 yt-dlp，或设置 ONLINE_VIDEO_DOWNLOADER_BIN_PATH 后重试；直链 mp4/webm 可不依赖 yt-dlp。";
  }
  return message;
}

function estimateDuration(segments: TranscriptSegment[]): number {
  return segments.reduce((duration, segment) => Math.max(duration, segment.end ?? segment.start), 0);
}

function videoContentType(filePath: string) {
  switch (path.extname(filePath).toLowerCase()) {
    case ".mov":
      return "video/quicktime";
    case ".mkv":
      return "video/x-matroska";
    case ".webm":
      return "video/webm";
    default:
      return "video/mp4";
  }
}
