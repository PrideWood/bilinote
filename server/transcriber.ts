import { access, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type { TranscriptSegment } from "./jobs.js";
import { ensureWhisperVadModel } from "./vad.js";
import { audioOutputDir, transcriptOutputDir } from "./video.js";

const execFileAsync = promisify(execFile);

export async function transcribeAudio(
  audioPath: string,
  jobId: string,
  options: {
    modelPath?: string;
    signal?: AbortSignal;
    language?: string;
    speechDetection?: boolean;
    vadBinPath?: string;
    vadModelPath?: string;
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

  let vadBin: string | undefined;
  let vadModelPath: string | undefined;
  if (options.speechDetection) {
    vadBin = options.vadBinPath || process.env.WHISPER_VAD_BIN_PATH || "whisper-vad-speech-segments";
    await assertExecutable(
      vadBin,
      "影视字幕需要 whisper-vad-speech-segments。请升级 whisper.cpp，或设置 WHISPER_VAD_BIN_PATH。"
    );
    vadModelPath = await ensureWhisperVadModel(options.vadModelPath, options.signal);
  }

  const duration = await getAudioDuration(audioPath);
  const chunkSeconds = Math.max(60, positiveNumber(process.env.WHISPER_CHUNK_SECONDS, 900));
  if (duration > chunkSeconds * 1.25) {
    return transcribeAudioChunks(audioPath, jobId, {
      whisperBin,
      modelPath,
      language,
      chunkSeconds,
      speechDetection: options.speechDetection,
      vadBin,
      vadModelPath,
      signal: options.signal,
      onProgress: options.onProgress,
      onPartial: options.onPartial
    });
  }

  if (options.speechDetection && vadBin && vadModelPath) {
    const segments = await transcribeSpeechAudio(audioPath, `${jobId}.speech`, {
      whisperBin,
      modelPath,
      language,
      vadBin,
      vadModelPath,
      signal: options.signal,
      onProgress: options.onProgress
    });
    await writeTranscriptCheckpoint(jobId, segments);
    return segments;
  }

  const outputBase = path.join(transcriptOutputDir, jobId);
  await runWhisper(whisperBin, modelPath, audioPath, language, outputBase, options);

  const srtPath = `${outputBase}.srt`;
  const txtPath = `${outputBase}.txt`;
  try {
    const srt = await readFile(srtPath, "utf8");
    const segments = cleanWhisperSegments(parseSrt(srt));
    if (segments.length > 0) {
      return segments;
    }
  } catch {
    // Fall back to txt below.
  }

  const text = await readFile(txtPath, "utf8");
  return cleanWhisperSegments(parsePlainTranscript(text));
}

interface ChunkTranscriptionOptions {
  whisperBin: string;
  modelPath: string;
  language: string;
  chunkSeconds: number;
  speechDetection?: boolean;
  vadBin?: string;
  vadModelPath?: string;
  signal?: AbortSignal;
  onProgress?: (progress: number) => void;
  onPartial?: (segments: TranscriptSegment[]) => void;
}

interface AudioChunk {
  path: string;
  timelineOffset: number;
  keepStart: number;
  keepEnd: number;
}

async function transcribeAudioChunks(
  audioPath: string,
  jobId: string,
  options: ChunkTranscriptionOptions
): Promise<TranscriptSegment[]> {
  const chunkDir = path.join(audioOutputDir, `${jobId}.${options.speechDetection ? "speech-" : ""}chunks`);
  await mkdir(chunkDir, { recursive: true });
  const chunks = options.speechDetection
    ? await prepareOverlappingAudioChunks(
        audioPath,
        chunkDir,
        options.chunkSeconds,
        positiveNumber(process.env.WHISPER_SUBTITLE_CHUNK_OVERLAP_SECONDS, 1.5),
        options.signal
      )
    : await prepareSequentialAudioChunks(audioPath, chunkDir, options.chunkSeconds, options.signal);
  if (chunks.length === 0) {
    throw new Error("长音频分段失败，未生成可转写的音频片段。");
  }

  const combined: TranscriptSegment[] = [];
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index];
    const chunkPath = chunk.path;
    const partName = `${jobId}.${options.speechDetection ? "speech-" : ""}part-${String(index).padStart(3, "0")}`;
    const outputBase = path.join(transcriptOutputDir, partName);
    let segments = await readExistingTranscript(outputBase);
    if (segments.length === 0) {
      const onProgress = (chunkProgress: number) => {
        const overall = ((index + chunkProgress / 100) / chunks.length) * 100;
        options.onProgress?.(Math.min(99, overall));
      };
      if (options.speechDetection && options.vadBin && options.vadModelPath) {
        segments = await transcribeSpeechAudio(chunkPath, partName, {
          whisperBin: options.whisperBin,
          modelPath: options.modelPath,
          language: options.language,
          vadBin: options.vadBin,
          vadModelPath: options.vadModelPath,
          signal: options.signal,
          onProgress
        });
        await writeTranscriptFiles(outputBase, segments);
      } else {
        await runWhisper(options.whisperBin, options.modelPath, chunkPath, options.language, outputBase, {
          signal: options.signal,
          onProgress
        });
        segments = await readExistingTranscript(outputBase);
      }
    }

    combined.push(
      ...segments.filter((segment) => {
        const midpoint = ((segment.end ?? segment.start) + segment.start) / 2;
        return midpoint >= chunk.keepStart &&
          (index === chunks.length - 1 ? midpoint <= chunk.keepEnd : midpoint < chunk.keepEnd);
      }).map((segment) => ({
        ...segment,
        start: segment.start + chunk.timelineOffset,
        end: segment.end === undefined ? undefined : segment.end + chunk.timelineOffset,
        timestamp: formatTimestamp(segment.start + chunk.timelineOffset)
      }))
    );
    await writeTranscriptCheckpoint(jobId, combined);
    options.onPartial?.([...combined]);
    options.onProgress?.(((index + 1) / chunks.length) * 100);
  }
  return cleanWhisperSegments(combined);
}

async function prepareSequentialAudioChunks(
  audioPath: string,
  chunkDir: string,
  chunkSeconds: number,
  signal?: AbortSignal
): Promise<AudioChunk[]> {
  let chunkPaths = await listAudioChunks(chunkDir);
  if (chunkPaths.length === 0) {
    await execFileAsync(
      "ffmpeg",
      [
        "-v",
        "error",
        "-y",
        "-i",
        audioPath,
        "-f",
        "segment",
        "-segment_time",
        String(chunkSeconds),
        "-reset_timestamps",
        "1",
        "-c:a",
        "pcm_s16le",
        path.join(chunkDir, "chunk-%03d.wav")
      ],
      { signal, maxBuffer: 4 * 1024 * 1024 }
    );
    chunkPaths = await listAudioChunks(chunkDir);
  }
  const chunks: AudioChunk[] = [];
  let offset = 0;
  for (const chunkPath of chunkPaths) {
    const duration = await getAudioDuration(chunkPath);
    chunks.push({ path: chunkPath, timelineOffset: offset, keepStart: 0, keepEnd: duration });
    offset += duration;
  }
  return chunks;
}

async function prepareOverlappingAudioChunks(
  audioPath: string,
  chunkDir: string,
  chunkSeconds: number,
  overlapSeconds: number,
  signal?: AbortSignal
): Promise<AudioChunk[]> {
  const duration = await getAudioDuration(audioPath);
  const plan = buildOverlappingChunkPlan(duration, chunkSeconds, overlapSeconds);
  const chunks: AudioChunk[] = [];
  for (let index = 0; index < plan.length; index += 1) {
    const window = plan[index];
    const chunkPath = path.join(chunkDir, `chunk-${String(index).padStart(3, "0")}.wav`);
    try {
      if ((await stat(chunkPath)).size < 1024) {
        throw new Error("incomplete chunk");
      }
    } catch {
      await execFileAsync(
        "ffmpeg",
        [
          "-v",
          "error",
          "-y",
          "-ss",
          ffmpegNumber(window.timelineOffset),
          "-t",
          ffmpegNumber(window.extractDuration),
          "-i",
          audioPath,
          "-ac",
          "1",
          "-ar",
          "16000",
          "-c:a",
          "pcm_s16le",
          chunkPath
        ],
        { signal, maxBuffer: 4 * 1024 * 1024 }
      );
    }
    chunks.push({
      path: chunkPath,
      timelineOffset: window.timelineOffset,
      keepStart: window.keepStart,
      keepEnd: window.keepEnd
    });
  }
  return chunks;
}

export function buildOverlappingChunkPlan(
  duration: number,
  chunkSeconds: number,
  overlapSeconds: number
): Array<{ timelineOffset: number; extractDuration: number; keepStart: number; keepEnd: number }> {
  return Array.from({ length: Math.ceil(duration / chunkSeconds) }, (_, index) => {
    const canonicalStart = index * chunkSeconds;
    const canonicalEnd = Math.min(duration, (index + 1) * chunkSeconds);
    const extractStart = Math.max(0, canonicalStart - overlapSeconds);
    const extractEnd = Math.min(duration, canonicalEnd + overlapSeconds);
    return {
      timelineOffset: extractStart,
      extractDuration: extractEnd - extractStart,
      keepStart: canonicalStart - extractStart,
      keepEnd: canonicalEnd - extractStart
    };
  });
}

export interface SpeechRange {
  start: number;
  end: number;
}

export interface CondensedSpeechWindow extends SpeechRange {
  processedStart: number;
  processedEnd: number;
}

interface SpeechTranscriptionOptions {
  whisperBin: string;
  modelPath: string;
  language: string;
  vadBin: string;
  vadModelPath: string;
  signal?: AbortSignal;
  onProgress?: (progress: number) => void;
}

async function transcribeSpeechAudio(
  audioPath: string,
  workId: string,
  options: SpeechTranscriptionOptions
): Promise<TranscriptSegment[]> {
  const audioDuration = await getAudioDuration(audioPath);
  const detected = await detectSpeechRanges(audioPath, options.vadBin, options.vadModelPath, options.signal);
  const windows = buildSpeechWindows(detected, audioDuration);
  if (windows.length === 0) {
    options.onProgress?.(100);
    return [];
  }

  const separatorSeconds = positiveNumber(process.env.WHISPER_VAD_SEPARATOR_SECONDS, 1.5);
  const batchSize = Math.max(1, Math.floor(positiveNumber(process.env.WHISPER_VAD_WINDOWS_PER_BATCH, 64)));
  const batches = Array.from({ length: Math.ceil(windows.length / batchSize) }, (_, index) =>
    windows.slice(index * batchSize, (index + 1) * batchSize)
  );
  const mapped: TranscriptSegment[] = [];
  for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
    const batch = batches[batchIndex];
    const timeline = buildCondensedTimeline(batch, separatorSeconds);
    const batchLabel = String(batchIndex).padStart(3, "0");
    const condensedAudioPath = path.join(audioOutputDir, `${workId}.batch-${batchLabel}.condensed.wav`);
    await createCondensedSpeechAudio(audioPath, condensedAudioPath, timeline, separatorSeconds, options.signal);

    const rawOutputBase = path.join(transcriptOutputDir, `${workId}.batch-${batchLabel}.raw`);
    await runWhisper(
      options.whisperBin,
      options.modelPath,
      condensedAudioPath,
      options.language,
      rawOutputBase,
      {
        signal: options.signal,
        onProgress: (progress) =>
          options.onProgress?.(((batchIndex + (progress / 100) * 0.9) / batches.length) * 100),
        subtitleOptimized: true
      }
    );
    const rawSegments = await readExistingTranscript(rawOutputBase);
    const mapping = analyzeCondensedSegments(rawSegments, timeline);
    mapped.push(...mapping.segments);
    if (mapping.ambiguousWindowIndexes.length > 0) {
      mapped.push(
        ...(await transcribeAmbiguousWindows(
          audioPath,
          workId,
          batchLabel,
          mapping.ambiguousWindowIndexes.map((index) => batch[index]),
          options,
          (progress) =>
            options.onProgress?.(((batchIndex + 0.9 + (progress / 100) * 0.1) / batches.length) * 100)
        ))
      );
    }
    options.onProgress?.(((batchIndex + 1) / batches.length) * 100);
  }
  return cleanWhisperSegments(mapped.sort((left, right) => left.start - right.start));
}

async function transcribeAmbiguousWindows(
  audioPath: string,
  workId: string,
  batchLabel: string,
  windows: SpeechRange[],
  options: SpeechTranscriptionOptions,
  onProgress?: (progress: number) => void
): Promise<TranscriptSegment[]> {
  if (windows.length === 0) {
    return [];
  }

  // A longer separator makes Whisper much less likely to bridge two speech
  // windows. Retrying all ambiguous windows in one batch also avoids loading a
  // 1.5 GB model once per sentence-sized window.
  const separatorSeconds = positiveNumber(process.env.WHISPER_VAD_RETRY_SEPARATOR_SECONDS, 3);
  const timeline = buildCondensedTimeline(windows, separatorSeconds);
  const label = `${batchLabel}-ambiguous`;
  const retryAudioPath = path.join(audioOutputDir, `${workId}.retry-${label}.condensed.wav`);
  await createCondensedSpeechAudio(
    audioPath,
    retryAudioPath,
    timeline,
    separatorSeconds,
    options.signal
  );
  const outputBase = path.join(transcriptOutputDir, `${workId}.retry-${label}`);
  await runWhisper(options.whisperBin, options.modelPath, retryAudioPath, options.language, outputBase, {
    signal: options.signal,
    onProgress,
    subtitleOptimized: true
  });
  const rawSegments = await readExistingTranscript(outputBase);
  const mapping = analyzeCondensedSegments(rawSegments, timeline);
  return [
    ...mapping.segments,
    ...mapCondensedSegmentsWithBestOverlap(
      rawSegments,
      timeline,
      new Set(mapping.ambiguousWindowIndexes)
    )
  ].sort((left, right) => left.start - right.start);
}

async function detectSpeechRanges(
  audioPath: string,
  vadBin: string,
  vadModelPath: string,
  signal?: AbortSignal
): Promise<SpeechRange[]> {
  const { stdout, stderr } = await execFileAsync(
    vadBin,
    [
      "--vad-model",
      vadModelPath,
      "--file",
      audioPath,
      "--vad-threshold",
      String(positiveNumber(process.env.WHISPER_VAD_THRESHOLD, 0.4)),
      "--vad-min-speech-duration-ms",
      String(positiveNumber(process.env.WHISPER_VAD_MIN_SPEECH_MS, 120)),
      "--vad-min-silence-duration-ms",
      String(positiveNumber(process.env.WHISPER_VAD_MIN_SILENCE_MS, 350)),
      "--vad-max-speech-duration-s",
      String(positiveNumber(process.env.WHISPER_VAD_MAX_SPEECH_SECONDS, 30)),
      "--vad-speech-pad-ms",
      String(positiveNumber(process.env.WHISPER_VAD_SPEECH_PAD_MS, 250)),
      "--vad-samples-overlap",
      String(positiveNumber(process.env.WHISPER_VAD_SAMPLES_OVERLAP, 0.1)),
      "--no-prints"
    ],
    { signal, maxBuffer: 4 * 1024 * 1024 }
  );
  return parseVadSpeechSegments(`${String(stdout)}\n${String(stderr)}`);
}

export function parseVadSpeechSegments(output: string): SpeechRange[] {
  return [...output.matchAll(/Speech segment \d+: start = ([\d.]+), end = ([\d.]+)/g)]
    .map((match) => ({ start: Number(match[1]) / 100, end: Number(match[2]) / 100 }))
    .filter((range) => Number.isFinite(range.start) && Number.isFinite(range.end) && range.end > range.start);
}

export function buildSpeechWindows(
  ranges: SpeechRange[],
  audioDuration: number,
  mergeGapSeconds = positiveNumber(process.env.WHISPER_VAD_MERGE_GAP_SECONDS, 0.8),
  maxWindowSeconds = positiveNumber(process.env.WHISPER_VAD_MAX_WINDOW_SECONDS, 30)
): SpeechRange[] {
  const normalized = ranges
    .map((range) => ({
      start: Math.max(0, Math.min(audioDuration, range.start)),
      end: Math.max(0, Math.min(audioDuration, range.end))
    }))
    .filter((range) => range.end - range.start >= 0.08)
    .sort((left, right) => left.start - right.start);
  const windows: SpeechRange[] = [];
  for (const range of normalized) {
    const current = windows.at(-1);
    if (
      current &&
      range.start - current.end <= mergeGapSeconds &&
      Math.max(current.end, range.end) - current.start <= maxWindowSeconds
    ) {
      current.end = Math.max(current.end, range.end);
    } else {
      windows.push({ ...range });
    }
  }
  return windows;
}

export function buildCondensedTimeline(
  windows: SpeechRange[],
  separatorSeconds = 1.5
): CondensedSpeechWindow[] {
  let processedOffset = 0;
  return windows.map((window, index) => {
    const duration = window.end - window.start;
    const mapped = {
      ...window,
      processedStart: processedOffset,
      processedEnd: processedOffset + duration
    };
    processedOffset = mapped.processedEnd + (index === windows.length - 1 ? 0 : separatorSeconds);
    return mapped;
  });
}

async function createCondensedSpeechAudio(
  inputPath: string,
  outputPath: string,
  windows: CondensedSpeechWindow[],
  separatorSeconds: number,
  signal?: AbortSignal
) {
  const filters: string[] = [];
  if (windows.length > 1) {
    filters.push(`[0:a]asplit=${windows.length}${windows.map((_, index) => `[source${index}]`).join("")}`);
  }
  for (let index = 0; index < windows.length; index += 1) {
    const source = windows.length === 1 ? "[0:a]" : `[source${index}]`;
    filters.push(
      `${source}atrim=start=${ffmpegNumber(windows[index].start)}:end=${ffmpegNumber(windows[index].end)},asetpts=PTS-STARTPTS[window${index}]`
    );
    if (index < windows.length - 1) {
      filters.push(`anullsrc=r=16000:cl=mono:d=${ffmpegNumber(separatorSeconds)}[separator${index}]`);
    }
  }
  const concatInputs = windows
    .flatMap((_, index) =>
      index < windows.length - 1 ? [`[window${index}]`, `[separator${index}]`] : [`[window${index}]`]
    )
    .join("");
  filters.push(`${concatInputs}concat=n=${windows.length * 2 - 1}:v=0:a=1[out]`);

  await execFileAsync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-y",
      "-i",
      inputPath,
      "-filter_complex",
      filters.join(";"),
      "-map",
      "[out]",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-c:a",
      "pcm_s16le",
      outputPath
    ],
    { signal, maxBuffer: 4 * 1024 * 1024 }
  );
}

export function mapCondensedSegments(
  segments: TranscriptSegment[],
  timeline: CondensedSpeechWindow[]
): TranscriptSegment[] {
  return analyzeCondensedSegments(segments, timeline).segments;
}

export function mapCondensedSegmentsWithBestOverlap(
  segments: TranscriptSegment[],
  timeline: CondensedSpeechWindow[],
  includedWindowIndexes = new Set(timeline.map((_, index) => index))
): TranscriptSegment[] {
  return segments.flatMap((segment) => {
    const rawStart = Math.max(0, segment.start);
    const rawEnd = segment.end ?? rawStart;
    const overlaps = timeline
      .map((window, index) => ({
        window,
        index,
        start: Math.max(rawStart, window.processedStart),
        end: Math.min(rawEnd, window.processedEnd)
      }))
      .filter((overlap) => includedWindowIndexes.has(overlap.index) && overlap.end - overlap.start >= 0.04)
      .sort((left, right) => right.end - right.start - (left.end - left.start));
    const best = overlaps[0];
    if (!best || !segment.text.trim()) {
      return [];
    }
    const start = best.window.start + best.start - best.window.processedStart;
    const end = best.window.start + best.end - best.window.processedStart;
    return [{ ...segment, start, end, timestamp: formatTimestamp(start), text: segment.text.trim() }];
  });
}

function analyzeCondensedSegments(
  segments: TranscriptSegment[],
  timeline: CondensedSpeechWindow[]
): { segments: TranscriptSegment[]; ambiguousWindowIndexes: number[] } {
  const mapped: TranscriptSegment[] = [];
  const ambiguous = new Set<number>();
  const overlapsBySegment = segments.map((segment) => {
    const rawStart = Math.max(0, segment.start);
    const rawEnd = segment.end ?? rawStart;
    const indexes = timeline
      .map((window, index) => ({ window, index }))
      .filter(({ window }) => rawEnd > window.processedStart && rawStart < window.processedEnd)
      .map(({ index }) => index);
    if (indexes.length > 1) {
      indexes.forEach((index) => ambiguous.add(index));
    }
    return { segment, rawStart, rawEnd, indexes };
  });

  for (const { segment, rawStart, rawEnd, indexes } of overlapsBySegment) {
    if (!segment.text.trim() || rawEnd <= rawStart || indexes.length !== 1 || ambiguous.has(indexes[0])) {
      continue;
    }
    const window = timeline[indexes[0]];
    const overlapStart = Math.max(rawStart, window.processedStart);
    const overlapEnd = Math.min(rawEnd, window.processedEnd);
    if (overlapEnd - overlapStart < 0.04) {
      continue;
    }
    const start = window.start + overlapStart - window.processedStart;
    const end = window.start + overlapEnd - window.processedStart;
    mapped.push({ start, end, timestamp: formatTimestamp(start), text: segment.text.trim() });
  }

  return { segments: mapped, ambiguousWindowIndexes: [...ambiguous].sort((left, right) => left - right) };
}

function ffmpegNumber(value: number): string {
  return value.toFixed(3).replace(/\.0+$/, "").replace(/(\.\d*?)0+$/, "$1");
}

function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

async function runWhisper(
  whisperBin: string,
  modelPath: string,
  audioPath: string,
  language: string,
  outputBase: string,
  options: { signal?: AbortSignal; onProgress?: (progress: number) => void; subtitleOptimized?: boolean }
) {
  const args = ["-m", modelPath, "-f", audioPath, "-l", language, "-pp", "-otxt", "-osrt", "-of", outputBase];
  if (options.subtitleOptimized) {
    args.push("-mc", "0", "-nth", "0.45", "-sns");
  }
  const disableGpu = process.env.WHISPER_DISABLE_GPU === "1";
  const firstArgs = disableGpu ? ["-ng", ...args] : args;
  let result = await runWhisperProcess(whisperBin, firstArgs, options);
  if (
    result.code !== 0 &&
    !disableGpu &&
    !options.signal?.aborted &&
    /(?:ggml_metal_buffer_init|failed to allocate buffer|metal.*allocat)/i.test(result.diagnostic)
  ) {
    result = await runWhisperProcess(whisperBin, ["-ng", ...args], options);
  }
  if (result.code !== 0) {
    throw new Error(
      `Whisper 转写失败（退出码 ${result.code ?? "未知"}）：${lastDiagnosticLine(result.diagnostic)}`
    );
  }
  options.onProgress?.(100);
}

async function runWhisperProcess(
  whisperBin: string,
  args: string[],
  options: { signal?: AbortSignal; onProgress?: (progress: number) => void }
): Promise<{ code: number | null; diagnostic: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      whisperBin,
      args,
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
      resolve({ code, diagnostic });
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
  await writeTranscriptFiles(outputBase, segments);
}

async function writeTranscriptFiles(outputBase: string, segments: TranscriptSegment[]) {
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

  for (const segment of segments.flatMap((item) => splitTranscriptSegment(item))) {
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
      joinedText.length <= 180 &&
      duration <= 18 &&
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

/**
 * Removes the characteristic long-window repetitions Whisper emits when it is
 * asked to decode silence, music, or an incorrectly detected language.
 */
export function cleanWhisperSegments(segments: TranscriptSegment[]): TranscriptSegment[] {
  const ordered = segments
    .map((segment) => ({ ...segment, text: segment.text.trim() }))
    .filter((segment) => segment.text)
    .sort((left, right) => left.start - right.start);
  const longIdentityCounts = new Map<string, number>();

  for (const segment of ordered) {
    const duration = (segment.end ?? segment.start) - segment.start;
    if (duration < 15) {
      continue;
    }
    const identity = normalizeSubtitleIdentity(segment.text);
    if (identity) {
      longIdentityCounts.set(identity, (longIdentityCounts.get(identity) ?? 0) + 1);
    }
  }

  return ordered.filter((segment) => {
    if (hasExcessiveTandemRepetition(segment.text)) {
      return false;
    }
    const duration = (segment.end ?? segment.start) - segment.start;
    const identity = normalizeSubtitleIdentity(segment.text);
    return duration < 15 || !identity || (longIdentityCounts.get(identity) ?? 0) < 2;
  });
}

function hasExcessiveTandemRepetition(text: string): boolean {
  const compact = text
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
  if (compact.length < 18) {
    return false;
  }

  const maxUnitLength = Math.min(64, Math.floor(compact.length / 3));
  for (let start = 0; start <= compact.length - 18; start += 1) {
    for (let unitLength = 6; unitLength <= maxUnitLength; unitLength += 1) {
      if (start + unitLength * 3 > compact.length) {
        break;
      }
      const unit = compact.slice(start, start + unitLength);
      if (
        compact.slice(start + unitLength, start + unitLength * 2) === unit &&
        compact.slice(start + unitLength * 2, start + unitLength * 3) === unit
      ) {
        return true;
      }
    }
  }
  return false;
}

function splitTranscriptSegment(segment: TranscriptSegment): TranscriptSegment[] {
  const text = segment.text.trim();
  const end = segment.end ?? segment.start;
  const duration = Math.max(0, end - segment.start);
  if (!text || (duration <= 18 && text.length <= 180)) {
    return text ? [{ ...segment, text }] : [];
  }

  let parts = text
    .split(/(?<=[。！？!?；;])\s*|(?<=\.)\s+(?=[A-Z])/u)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 1) {
    const targetParts = Math.max(Math.ceil(duration / 18), Math.ceil(text.length / 180));
    parts = splitTextEvenly(text, targetParts);
  } else {
    parts = parts.flatMap((part) =>
      part.length <= 180 ? [part] : splitTextEvenly(part, Math.ceil(part.length / 180))
    );
  }
  if (parts.length <= 1 || duration <= 0) {
    return [{ ...segment, text }];
  }

  const totalWeight = parts.reduce((sum, part) => sum + Math.max(1, part.length), 0);
  let cursor = segment.start;
  return parts.map((part, index) => {
    const partEnd = index === parts.length - 1
      ? end
      : cursor + (duration * Math.max(1, part.length)) / totalWeight;
    const split = {
      start: cursor,
      end: partEnd,
      timestamp: formatTimestamp(cursor),
      text: part
    };
    cursor = partEnd;
    return split;
  });
}

function splitTextEvenly(text: string, requestedParts: number): string[] {
  const partCount = Math.max(1, Math.min(requestedParts, Math.ceil(text.length / 12)));
  const parts: string[] = [];
  let remaining = text.trim();
  for (let index = 0; index < partCount - 1 && remaining; index += 1) {
    const remainingParts = partCount - index;
    const target = Math.round(remaining.length / remainingParts);
    const radius = Math.max(8, Math.floor(target * 0.35));
    let splitAt = -1;
    for (let distance = 0; distance <= radius; distance += 1) {
      for (const candidate of [target + distance, target - distance]) {
        if (candidate > 0 && candidate < remaining.length && /[\s,，、:：]/u.test(remaining[candidate])) {
          splitAt = candidate + 1;
          break;
        }
      }
      if (splitAt > 0) {
        break;
      }
    }
    splitAt = splitAt > 0 ? splitAt : target;
    parts.push(remaining.slice(0, splitAt).trim());
    remaining = remaining.slice(splitAt).trim();
  }
  if (remaining) {
    parts.push(remaining);
  }
  return parts.filter(Boolean);
}

export function groupSubtitleTranscript(segments: TranscriptSegment[]): TranscriptSegment[] {
  const sentenceSegmenter = new Intl.Segmenter(undefined, { granularity: "sentence" });
  const grouped: TranscriptSegment[] = [];
  const ordered = segments
    .map((cue) => ({ ...cue, text: cue.text.replace(/\s+/gu, " ").trim() }))
    .filter((cue) => cue.text && Number.isFinite(cue.start))
    .sort((left, right) => left.start - right.start);
  for (const [index, cue] of ordered.entries()) {
    const { text } = cue;
    const cueEnd = Math.min(cue.end ?? cue.start, ordered[index + 1]?.start ?? Infinity);
    const duration = Math.max(0, cueEnd - cue.start);

    for (const part of sentenceSegmenter.segment(text)) {
      // When a source cue contains multiple sentences, there are no measured
      // times inside it. Estimate those boundaries within the original cue.
      const start = cue.start + duration * part.index / text.length;
      const end = cue.end === undefined
        ? undefined
        : cue.start + duration * (part.index + part.segment.length) / text.length;
      const sentence = part.segment.trim();
      const previous = grouped.at(-1);
      const gap = previous ? start - (previous.end ?? previous.start) : Infinity;
      if (previous && part.index === 0 && previous.end !== undefined &&
          gap >= -0.25 && gap <= 0.8 &&
          !/[.!?。！？…]["'”’」』）)]*$/u.test(previous.text) &&
          !/^[-–—]\s/u.test(sentence) &&
          (end ?? start) - previous.start <= 26 &&
          previous.text.length + sentence.length <= 320) {
        const separator = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]$/u.test(previous.text) &&
          /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(sentence) ? "" : " ";
        previous.text += separator + sentence;
        previous.end = Math.max(previous.end, end ?? start);
      } else {
        grouped.push({ start, end, timestamp: formatTimestamp(start), text: sentence });
      }
    }
  }
  return grouped;
}

export function formatSubtitleSegments(segments: TranscriptSegment[]): TranscriptSegment[] {
  const ordered = segments
    .map((segment, index) => ({ ...segment, text: segment.text.trim(), sourceIndex: index }))
    .filter((segment) => segment.text && Number.isFinite(segment.start) && segment.start >= 0)
    .sort((left, right) => left.start - right.start || left.sourceIndex - right.sourceIndex);
  const cleaned: Array<TranscriptSegment & { end: number }> = [];
  let repeatIdentity = "";
  let repeatChainEnd = Number.NEGATIVE_INFINITY;

  for (let index = 0; index < ordered.length; index += 1) {
    const segment = ordered[index];
    const inferredEnd = ordered.slice(index + 1).find((candidate) => candidate.start > segment.start)?.start;
    const end = segment.end ?? inferredEnd ?? segment.start + 2;
    if (!Number.isFinite(end) || end - segment.start < 0.08) {
      continue;
    }
    const identity = normalizeSubtitleIdentity(segment.text);
    if (identity && identity === repeatIdentity && segment.start <= repeatChainEnd + 0.35) {
      repeatChainEnd = Math.max(repeatChainEnd, end);
      continue;
    }
    cleaned.push({ ...segment, end });
    repeatIdentity = identity;
    repeatChainEnd = end;
  }

  const expanded = cleaned.flatMap((segment) => {
    const cues = splitSubtitleCues(segment.text);
    const duration = segment.end - segment.start;
    return cues.map((text, index) => ({
      start: segment.start + (duration * index) / cues.length,
      end: segment.start + (duration * (index + 1)) / cues.length,
      timestamp: "",
      text
    }));
  });

  return expanded.flatMap((segment, index) => {
    const nextStart = expanded[index + 1]?.start ?? Number.POSITIVE_INFINITY;
    const end = Math.min(segment.end ?? segment.start, segment.start + 7, nextStart);
    if (end - segment.start < 0.08) {
      return [];
    }
    return [{ ...segment, end, timestamp: formatTimestamp(segment.start) }];
  });
}

function normalizeSubtitleIdentity(text: string): string {
  return text
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/^[-–—]\s*/, "")
    .replace(/[\p{P}\p{S}\s]+/gu, "");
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
    if (word.length > lineLimit) {
      if (current) {
        lines.push(current);
        current = "";
      }
      const chunks = Array.from({ length: Math.ceil(word.length / lineLimit) }, (_, index) =>
        word.slice(index * lineLimit, (index + 1) * lineLimit)
      );
      lines.push(...chunks.slice(0, -1));
      current = chunks.at(-1) ?? "";
      continue;
    }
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
    await execFileAsync(process.platform === "win32" ? "where" : "which", [command]);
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
  return /[。！？!?；;.]$/.test(text.trim());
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
