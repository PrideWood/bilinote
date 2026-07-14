import assert from "node:assert/strict";
import test from "node:test";
import { buildAudioExtractionArgs } from "./video.js";

test("keeps the source media timeline when extracting audio", () => {
  const args = buildAudioExtractionArgs("movie.mkv", "movie.wav");
  const filterIndex = args.indexOf("-af");

  assert.ok(filterIndex >= 0);
  assert.equal(args[filterIndex + 1], "aresample=async=1:first_pts=0");
  assert.equal(args.at(-1), "movie.wav");
});
