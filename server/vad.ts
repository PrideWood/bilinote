import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { access, mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const VAD_MODEL_FILENAME = "ggml-silero-v6.2.0.bin";
const VAD_MODEL_URL =
  "https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v6.2.0.bin";
const VAD_MODEL_SIZE = 885_098;
const VAD_MODEL_SHA256 = "2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987";
const pendingInstalls = new Map<string, Promise<string>>();

export function defaultWhisperVadModelPath(): string {
  const modelsDir = path.resolve(process.env.WHISPER_MODELS_DIR || "models");
  return path.resolve(process.env.WHISPER_VAD_MODEL_PATH || path.join(modelsDir, VAD_MODEL_FILENAME));
}

export async function ensureWhisperVadModel(
  requestedPath?: string,
  signal?: AbortSignal
): Promise<string> {
  if (signal?.aborted) {
    throw new Error("任务已取消");
  }
  const modelPath = path.resolve(requestedPath || defaultWhisperVadModelPath());
  const customModel = path.basename(modelPath) !== VAD_MODEL_FILENAME;
  if (await isUsableVadModel(modelPath, customModel)) {
    return modelPath;
  }

  const pending = pendingInstalls.get(modelPath);
  if (pending) {
    return waitForInstall(pending, signal);
  }

  const install = downloadVadModel(modelPath)
    .finally(() => pendingInstalls.delete(modelPath));
  pendingInstalls.set(modelPath, install);
  return waitForInstall(install, signal);
}

async function downloadVadModel(modelPath: string): Promise<string> {
  const modelUrl = process.env.WHISPER_VAD_MODEL_URL || VAD_MODEL_URL;
  const temporaryPath = `${modelPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await mkdir(path.dirname(modelPath), { recursive: true });
    const response = await fetch(modelUrl);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    if (!response.body) {
      throw new Error("响应体为空");
    }
    await pipeline(Readable.fromWeb(response.body), createWriteStream(temporaryPath));
    if (!(await isOfficialVadModel(temporaryPath))) {
      throw new Error("文件大小或 SHA-256 校验不匹配");
    }
    await rename(temporaryPath, modelPath);
    return modelPath;
  } catch (error) {
    await rm(temporaryPath, { force: true });
    const detail = error instanceof Error ? error.message : "未知错误";
    throw new Error(
      `影视字幕需要 Silero VAD 模型，但自动安装失败（${detail}）。请从 ${VAD_MODEL_URL} 下载后放到 ${modelPath}，或设置 WHISPER_VAD_MODEL_PATH。`
    );
  }
}

function waitForInstall(install: Promise<string>, signal?: AbortSignal): Promise<string> {
  if (!signal) {
    return install;
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener("abort", onAbort);
      callback();
    };
    const onAbort = () => finish(() => reject(new Error("任务已取消")));
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
    }
    install.then(
      (modelPath) => finish(() => resolve(modelPath)),
      (error) => finish(() => reject(error))
    );
  });
}

async function isUsableVadModel(modelPath: string, customModel: boolean): Promise<boolean> {
  try {
    await access(modelPath);
    if (customModel) {
      return (await stat(modelPath)).size > 0;
    }
    return isOfficialVadModel(modelPath);
  } catch {
    return false;
  }
}

async function isOfficialVadModel(modelPath: string): Promise<boolean> {
  const info = await stat(modelPath);
  if (info.size !== VAD_MODEL_SIZE) {
    return false;
  }
  const digest = createHash("sha256").update(await readFile(modelPath)).digest("hex");
  return digest === VAD_MODEL_SHA256;
}
