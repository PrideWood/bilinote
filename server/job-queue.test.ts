import assert from "node:assert/strict";
import { test } from "node:test";
import { enqueueJob, sortBatchFiles } from "./job-queue.js";

test("numbered batch files are ordered numerically", () => {
  const files = ["part10.mp4", "part2.mp4", "part1.mp3"].map((originalname) => ({ originalname }));
  assert.deepEqual(sortBatchFiles(files).map((file) => file.originalname), ["part1.mp3", "part2.mp4", "part10.mp4"]);
});

test("unnumbered batches keep selection order", () => {
  const files = ["z.mp4", "a.mp3", "b.wav"].map((originalname) => ({ originalname }));
  assert.deepEqual(sortBatchFiles(files), files);
});

test("the final number orders episodes with a year prefix", () => {
  const files = ["2024_episode10.mp4", "2024_episode2.mp4"].map((originalname) => ({ originalname }));
  assert.deepEqual(sortBatchFiles(files).map((file) => file.originalname), ["2024_episode2.mp4", "2024_episode10.mp4"]);
});

test("episode numbers take precedence over repeated resolution tags", () => {
  const files = [
    "(纪录片典藏)P7_玄奘之路 第7集 [1080P]_全集 [1080P].mp3",
    "(纪录片典藏)P2_玄奘之路 第2集 [1080P]_全集 [1080P].mp3",
    "(纪录片典藏)P10_玄奘之路 第10集 [1080P]_全集 [1080P].mp3"
  ].map((originalname) => ({ originalname }));
  assert.deepEqual(sortBatchFiles(files).map((file) => file.originalname), [
    files[1].originalname, files[0].originalname, files[2].originalname
  ]);
});

test("jobs run one at a time and continue after failure", async () => {
  const events: string[] = [];
  const first = enqueueJob(async () => {
    events.push("first start");
    await new Promise((resolve) => setTimeout(resolve, 10));
    events.push("first end");
    throw new Error("failed");
  });
  const second = enqueueJob(async () => {
    events.push("second start");
    events.push("second end");
  });
  await assert.rejects(first);
  await second;
  assert.deepEqual(events, ["first start", "first end", "second start", "second end"]);
});
