import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { JobRecord } from "./jobs.js";
import { day, defaultPolicy, executeCleanup, parsePolicy, planCleanup, readPolicy, savePolicy,
  scanStorage, type StorageState } from "./storage.js";
import { storageManager } from "./storage-routes.js";

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "bilinote-storage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state: StorageState = { jobs: [], pending: new Set(), busy: new Set(), uploading: false, historyValid: true };
  const now = Date.now();
  async function file(name: string, age = 10, content = "0000ftypisom") {
    const target = path.join(root, name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
    const time = new Date(now - age * day);
    await utimes(target, time, time);
    return target;
  }
  function job(status: JobRecord["status"], age: number, storedPath?: string) {
    const date = new Date(now - age * day).toISOString();
    const job: JobRecord = {
      id: randomUUID(), status, createdAt: date, updatedAt: date, progress: 100, message: "", error: null,
      result: { video: { originalName: "test.mp4", storedPath }, transcript: [] }
    };
    state.jobs.push(job);
    return job;
  }
  const plan = async () => planCleanup(await scanStorage(root), defaultPolicy, state, now);
  return { root, state, file, job, plan };
}

test("B policy uses the later timestamp and keeps failed media for a week", async t => {
  const { file, job, plan } = await fixture(t);
  const upload = await file("videos/" + "a".repeat(32));
  const done = job("done", 2, upload);
  await file(`audio/${done.id}.wav`);
  await file(`audio/${done.id}.speech-chunks/chunk-000.wav`);
  await file(`audio/${done.id}.speech.batch-000.condensed.wav`, 0.5);
  const failed = job("failed", 6);
  await file(`audio/${failed.id}.wav`);
  const expired = job("failed", 7);
  await file(`audio/${expired.id}.wav`);
  const { preview } = await plan();
  assert.equal(preview.count, 3);
  assert.equal(preview.groups.audio.count, 2);
  assert.equal(preview.groups.failed.count, 1);
  assert.equal(preview.usage.audio, 60);
  assert.equal(preview.bytes, 36);
});

test("preview excludes active, pending, shared and unverified media and rejects stale input", async t => {
  const { file, job, plan, state } = await fixture(t);
  const video = await file("videos/" + "a".repeat(32));
  job("done", 9, video);
  const active = job("queued", 9, video);
  await file(`audio/${active.id}.wav`);
  const locked = job("failed", 9);
  state.busy.add(locked.id);
  await file(`audio/${locked.id}.wav`);
  state.pending.add(await file("videos/" + "b".repeat(32)));
  await file("videos/" + "f".repeat(32));
  state.uploading = true;
  assert.equal((await plan()).preview.count, 0);
  state.uploading = false;
  const first = await plan();
  assert.equal(first.preview.count, 1);
  assert.equal(first.preview.groups.orphan.count, 1);
  active.status = "done";
  assert.notEqual((await plan()).preview.token, first.preview.token);
  state.historyValid = false;
  await assert.rejects(plan, /任务历史/);
});

test("only eligible media is removed, including orphan files and empty chunk directories", async t => {
  const { root, file, job, plan } = await fixture(t);
  const upload = await file("videos/" + "a".repeat(32));
  const done = job("done", 10, upload);
  const subtitle = await file("videos/" + "b".repeat(32));
  done.result!.video.subtitlePath = subtitle;
  const keep = [subtitle, await file("videos/" + "c".repeat(32), 9, "WEBVTT\n"),
    await file("videos/notes.txt"), await file("cache/result.json"), await file("transcripts/a.srt"),
    await file("jobs.json"), await file("videos/" + "d".repeat(32), 3), await file("audio/unrelated.wav")];
  await symlink(keep[0], path.join(root, "videos", "e".repeat(32)));
  const chunk = await file(`audio/${done.id}.chunks/chunk-000.wav`);
  const orphan = await file("videos/" + "f".repeat(32));
  const changed = await file(`audio/${done.id}.wav`);
  const { candidates } = await plan();
  assert.equal(candidates.length, 4);
  await writeFile(changed, "replacement");
  assert.deepEqual(executeCleanup(root, candidates), { count: 3, bytes: 36, failed: 1 });
  for (const item of [...keep, changed]) assert.ok(existsSync(item));
  for (const item of [upload, path.dirname(chunk), orphan]) assert.ok(!existsSync(item));
  assert.equal((await plan()).preview.count, 0);
});

test("automatic cleanup needs opt-in, survives restart and honors disabled or corrupt settings", async t => {
  const { root, state, file } = await fixture(t);
  const orphan = await file("videos/" + "f".repeat(32));
  assert.deepEqual(await readPolicy(root), defaultPolicy);
  const run = () => storageManager(root, () => state).scheduledCleanup();
  await run();
  assert.ok(existsSync(orphan));
  await savePolicy(root, { ...defaultPolicy, enabled: true });
  await run();
  assert.ok(!existsSync(orphan));
  const next = await file("videos/" + "a".repeat(32));
  await savePolicy(root, defaultPolicy);
  await run();
  assert.equal((await readFile(next)).length, 12);
  for (const days of [-1, 0, "1", 1.5, 366, null]) assert.equal(parsePolicy({ ...defaultPolicy, videoDays: days }), undefined);
  await file("storage.json", 0, "{}");
  await assert.rejects(readPolicy(root));
});
