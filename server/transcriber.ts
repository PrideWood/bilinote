import { access, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type { TranscriptSegment } from "./jobs.js";
import { audioOutputDir, transcriptOutputDir } from "./video.js";

const execFileAsync = promisify(execFile);

export async function transcribeAudio(
  audioPath: string,
  jobId: string,
  options: {
    modelPath?: string;
    signal?: AbortSignal;
    language?: string;
    onProgress?: (progress: number) => void;
    onPartial?: (segments: TranscriptSegment[]) => void;
  } = {}
): Promise<TranscriptSegment[]> {
  const whisperBin = process.env.WHISPER_BIN_PATH || "whisper-cli";
  const modelPath = options.modelPath || process.env.WHISPER_MODEL_PATH || "./models/ggml-large-v3-turbo.bin";
  const language = normalizeWhisperLanguage(options.language || process.env.WHISPER_LANGUAGE || "auto");

  await assertExecutable(whisperBin, "未找到 whisper-cli，请设置 WHISPER_BIN_PATH。");
  await assertReadable(modelPath, "未找到 Whisper 模型文件，请设置 WHISPER_MODEL_PATH。");
  await assertNonEmptyAudio(audioPath);

  const duration = await getAudioDuration(audioPath);
  const chunkSeconds = Math.max(60, Number(process.env.WHISPER_CHUNK_SECONDS || 900));
  if (duration > chunkSeconds * 1.25) {
    return transcribeAudioChunks(audioPath, jobId, {
      whisperBin,
      modelPath,
      language,
      chunkSeconds,
      signal: options.signal,
      onProgress: options.onProgress,
      onPartial: options.onPartial
    });
  }

  const outputBase = path.join(transcriptOutputDir, jobId);
  await runWhisper(whisperBin, modelPath, audioPath, language, outputBase, options);

  const srtPath = `${outputBase}.srt`;
  const txtPath = `${outputBase}.txt`;
  try {
    const srt = await readFile(srtPath, "utf8");
    const segments = parseSrt(srt);
    if (segments.length > 0) {
      return segments;
    }
  } catch {
    // Fall back to txt below.
  }

  const text = await readFile(txtPath, "utf8");
  return parsePlainTranscript(text);
}

interface ChunkTranscriptionOptions {
  whisperBin: string;
  modelPath: string;
  language: string;
  chunkSeconds: number;
  signal?: AbortSignal;
  onProgress?: (progress: number) => void;
  onPartial?: (segments: TranscriptSegment[]) => void;
}

async function transcribeAudioChunks(
  audioPath: string,
  jobId: string,
  options: ChunkTranscriptionOptions
): Promise<TranscriptSegment[]> {
  const chunkDir = path.join(audioOutputDir, `${jobId}.chunks`);
  await mkdir(chunkDir, { recursive: true });
  let chunks = await listAudioChunks(chunkDir);
  if (chunks.length === 0) {
    await execFileAsync(
      "ffmpeg",
      [
        "-y",
        "-i",
        audioPath,
        "-f",
        "segment",
        "-segment_time",
        String(options.chunkSeconds),
        "-reset_timestamps",
        "1",
        "-c:a",
        "pcm_s16le",
        path.join(chunkDir, "chunk-%03d.wav")
      ],
      { signal: options.signal }
    );
    chunks = await listAudioChunks(chunkDir);
  }
  if (chunks.length === 0) {
    throw new Error("长音频分段失败，未生成可转写的音频片段。");
  }

  const combined: TranscriptSegment[] = [];
  let offset = 0;
  for (let index = 0; index < chunks.length; index += 1) {
    const chunkPath = chunks[index];
    const outputBase = path.join(transcriptOutputDir, `${jobId}.part-${String(index).padStart(3, "0")}`);
    let segments = await readExistingTranscript(outputBase);
    if (segments.length === 0) {
      await runWhisper(options.whisperBin, options.modelPath, chunkPath, options.language, outputBase, {
        signal: options.signal,
        onProgress: (chunkProgress) => {
          const overall = ((index + chunkProgress / 100) / chunks.length) * 100;
          options.onProgress?.(Math.min(99, overall));
        }
      });
      segments = await readExistingTranscript(outputBase);
    }

    combined.push(
      ...segments.map((segment) => ({
        ...segment,
        start: segment.start + offset,
        end: segment.end === undefined ? undefined : segment.end + offset,
        timestamp: formatTimestamp(segment.start + offset)
      }))
    );
    offset += await getAudioDuration(chunkPath);
    await writeTranscriptCheckpoint(jobId, combined);
    options.onPartial?.([...combined]);
    options.onProgress?.(((index + 1) / chunks.length) * 100);
  }
  return combined;
}

async function runWhisper(
  whisperBin: string,
  modelPath: string,
  audioPath: string,
  language: string,
  outputBase: string,
  options: { signal?: AbortSignal; onProgress?: (progress: number) => void }
) {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      whisperBin,
      ["-m", modelPath, "-f", audioPath, "-l", language, "-pp", "-otxt", "-osrt", "-of", outputBase],
      { signal: options.signal }
    );
    let diagnostic = "";
    let progressBuffer = "";
    const handleOutput = (chunk: Buffer) => {
      const text = chunk.toString();
      diagnostic = `${diagnostic}${text}`.slice(-32_000);
      progressBuffer = `${progressBuffer}${text}`.slice(-500);
      for (const match of progressBuffer.matchAll(/progress\s*=\s*(\d{1,3})%/g)) {
        options.onProgress?.(Math.min(100, Number(match[1])));
      }
    };
    child.stdout.on("data", handleOutput);
    child.stderr.on("data", handleOutput);
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        options.onProgress?.(100);
        resolve();
      } else {
        reject(new Error(`Whisper 转写失败（退出码 ${code ?? "未知"}）：${lastDiagnosticLine(diagnostic)}`));
      }
    });
  });
}

async function readExistingTranscript(outputBase: string): Promise<TranscriptSegment[]> {
  try {
    return parseSrt(await readFile(`${outputBase}.srt`, "utf8"));
  } catch {
    return [];
  }
}

async function writeTranscriptCheckpoint(jobId: string, segments: TranscriptSegment[]) {
  const outputBase = path.join(transcriptOutputDir, jobId);
  await Promise.all([
    writeFile(`${outputBase}.srt`, segmentsToSrt(segments), "utf8"),
    writeFile(`${outputBase}.txt`, segmentsToTxt(segments), "utf8")
  ]);
}

async function listAudioChunks(chunkDir: string) {
  return (await readdir(chunkDir))
    .filter((filename) => /^chunk-\d+\.wav$/i.test(filename))
    .sort()
    .map((filename) => path.join(chunkDir, filename));
}

async function getAudioDuration(audioPath: string): Promise<number> {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "default=noprint_wrappers=1:nokey=1",
    audioPath
  ]);
  const duration = Number(stdout.trim());
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error("无法读取音频时长。");
  }
  return duration;
}

function normalizeWhisperLanguage(value: string): string {
  const normalized = value.trim().toLowerCase();
  return /^[a-z]{2,3}(?:-[a-z]{2})?$/.test(normalized) ? normalized : "auto";
}

function lastDiagnosticLine(value: string): string {
  return value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1) || "未返回错误详情";
}

export function parsePlainTranscript(text: string): TranscriptSegment[] {
  return text
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, index) => ({
      start: index,
      timestamp: formatTimestamp(index),
      text: line.replace(/^\[[^\]]+\]\s*/, "")
    }));
}

export function parseSubtitleText(text: string): TranscriptSegment[] {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (normalized.includes("-->")) {
    return parseTimedSubtitle(normalized);
  }
  return parsePlainTranscript(normalized);
}

export function transcriptSegmentsToText(segments: TranscriptSegment[]): string {
  return segments.map((segment) => `[${segment.timestamp}] ${segment.text}`).join("\n");
}

export function mergeTranscriptSegments(segments: TranscriptSegment[]): TranscriptSegment[] {
  const merged: TranscriptSegment[] = [];
  let current: TranscriptSegment | undefined;

  for (const segment of segments) {
    const text = segment.text.trim();
    if (!text) {
      continue;
    }

    if (!current) {
      current = { ...segment, text };
      continue;
    }

    const joinedText = joinTranscriptText(current.text, text);
    const gap = segment.start - (current.end ?? current.start);
    const duration = (segment.end ?? segment.start) - current.start;
    const currentHasSentenceEnd = endsWithStrongPunctuation(current.text);
    const nextLooksLikeContinuation = startsWithContinuation(text);
    const shouldMerge =
      gap <= 1.8 &&
      joinedText.length <= 240 &&
      duration <= 32 &&
      (!currentHasSentenceEnd || nextLooksLikeContinuation);

    if (shouldMerge) {
      current = {
        start: current.start,
        end: segment.end ?? segment.start,
        timestamp: current.timestamp,
        text: joinedText
      };
    } else {
      merged.push(current);
      current = { ...segment, text };
    }
  }

  if (current) {
    merged.push(current);
  }

  return merged;
}

export function formatSubtitleSegments(segments: TranscriptSegment[]): TranscriptSegment[] {
  return segments.flatMap((segment) => {
    const cues = splitSubtitleCues(segment.text.trim());
    if (cues.length === 0) {
      return [];
    }
    const start = segment.start;
    const end = Math.max(start + 0.8, segment.end ?? start + Math.max(2, cues.length * 1.5));
    const cueDuration = (end - start) / cues.length;
    return cues.map((text, index) => {
      const cueStart = start + cueDuration * index;
      const cueEnd = index === cues.length - 1 ? end : start + cueDuration * (index + 1);
      return {
        start: cueStart,
        end: cueEnd,
        timestamp: formatTimestamp(cueStart),
        text
      };
    });
  });
}

function splitSubtitleCues(text: string): string[] {
  if (!text) {
    return [];
  }
  const isMostlyCjk = (text.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/g)?.length ?? 0) > text.length * 0.25;
  const lineLimit = isMostlyCjk ? 20 : 42;
  const lines = isMostlyCjk || !text.includes(" ")
    ? Array.from({ length: Math.ceil(text.length / lineLimit) }, (_, index) =>
        text.slice(index * lineLimit, (index + 1) * lineLimit)
      )
    : wrapSubtitleWords(text, lineLimit);
  const cues: string[] = [];
  for (let index = 0; index < lines.length; index += 2) {
    cues.push(lines.slice(index, index + 2).join("\n"));
  }
  return cues;
}

function wrapSubtitleWords(text: string, lineLimit: number): string[] {
  const lines: string[] = [];
  let current = "";
  for (const word of text.split(/\s+/)) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= lineLimit || !current) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) {
    lines.push(current);
  }
  return lines;
}

export function segmentsToTxt(segments: TranscriptSegment[]): string {
  return `${transcriptSegmentsToText(segments)}\n`;
}

export function segmentsToSrt(segments: TranscriptSegment[]): string {
  return segments
    .map((segment, index) =>
      [
        String(index + 1),
        `${formatSrtTimestamp(segment.start)} --> ${formatSrtTimestamp(segment.end ?? segment.start + 2)}`,
        segment.text,
        ""
      ].join("\n")
    )
    .join("\n");
}

async function assertReadable(filePath: string, message: string) {
  try {
    await access(filePath);
  } catch {
    throw new Error(message);
  }
}

async function assertExecutable(command: string, message: string) {
  if (command.includes("/") || path.isAbsolute(command)) {
    await assertReadable(command, message);
    return;
  }

  try {
    await execFileAsync("which", [command]);
  } catch {
    throw new Error(message);
  }
}

async function assertNonEmptyAudio(audioPath: string) {
  const info = await stat(audioPath);
  if (info.size < 1024) {
    throw new Error("音频文件为空或过短，无法转写。请确认视频包含可用音轨。");
  }
}

function parseSrt(srt: string): TranscriptSegment[] {
  return parseTimedSubtitle(srt);
}

function parseTimedSubtitle(srt: string): TranscriptSegment[] {
  const segments: TranscriptSegment[] = [];
  for (const block of srt.split(/\n\s*\n/)) {
    const lines = block.trim().split(/\n/);
    const timeLine = lines.find((line) => line.includes("-->"));
    if (!timeLine) {
      continue;
    }

    const [startRaw, endRaw] = timeLine.split("-->").map((item) => item.trim());
    const text = lines
      .slice(lines.indexOf(timeLine) + 1)
      .map((line) => cleanSubtitleText(line))
      .join(" ")
      .trim();
    if (!text) {
      continue;
    }

    const start = parseSrtTimestamp(startRaw);
    segments.push({
      start,
      end: parseSrtTimestamp(endRaw),
      timestamp: formatTimestamp(start),
      text
    });
  }
  return segments;
}

function parseSrtTimestamp(value: string): number {
  const match = value.match(/(?:(\d+):)?(\d+):(\d+)[,.](\d+)/);
  if (!match) {
    return 0;
  }
  const [, hours = "0", minutes, seconds, milliseconds] = match;
  return (
    Number(hours) * 3600 +
    Number(minutes) * 60 +
    Number(seconds) +
    Number(milliseconds) / 1000
  );
}

function cleanSubtitleText(value: string): string {
  return value
    .replace(/<[^>]+>/g, "")
    .replace(/\{\\[^}]+\}/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function formatTimestamp(seconds: number): string {
  const safeSeconds = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  const remainingSeconds = safeSeconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(remainingSeconds).padStart(2, "0")}`;
  }
  return `${String(minutes).padStart(2, "0")}:${String(remainingSeconds).padStart(2, "0")}`;
}

function formatSrtTimestamp(seconds: number): string {
  const safeSeconds = Math.max(0, seconds);
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  const wholeSeconds = Math.floor(safeSeconds % 60);
  const milliseconds = Math.floor((safeSeconds - Math.floor(safeSeconds)) * 1000);
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(
    wholeSeconds
  ).padStart(2, "0")},${String(milliseconds).padStart(3, "0")}`;
}

function endsWithStrongPunctuation(text: string): boolean {
  return /[。！？!?；;]$/.test(text.trim());
}

function startsWithContinuation(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) {
    return false;
  }
  if (/^[,，.。!?！？;；:：、)]/.test(trimmed)) {
    return true;
  }
  return /^(and|or|but|so|because|then|that|which|who|when|where|while|if|to|of|for|with|in|on|at|as)\b/i.test(
    trimmed
  );
}

function joinTranscriptText(left: string, right: string): string {
  if (/^[,，.。!?！？;；:：]/.test(right)) {
    return `${left}${right}`;
  }
  if (/[A-Za-z0-9]$/.test(left) && /^[A-Za-z0-9]/.test(right)) {
    return `${left} ${right}`;
  }
  if (/[\u4e00-\u9fff]$/.test(left) && /^[\u4e00-\u9fff]/.test(right)) {
    return `${left}，${right}`;
  }
  return `${left}${right}`;
}
