import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCondensedTimeline,
  buildOverlappingChunkPlan,
  buildSpeechWindows,
  formatSubtitleSegments,
  mapCondensedSegments,
  parseSubtitleText,
  parseVadSpeechSegments,
  segmentsToSrt
} from "./transcriber.js";

test("parses timed subtitles and preserves their timestamps", () => {
  const segments = parseSubtitleText(
    "1\n00:00:01,250 --> 00:00:03,500\nBonjour tout le monde.\n"
  );

  assert.equal(segments.length, 1);
  assert.equal(segments[0].start, 1.25);
  assert.equal(segments[0].end, 3.5);
  assert.equal(segments[0].text, "Bonjour tout le monde.");
});

test("formats long Latin dialogue as two-line subtitle cues", () => {
  const formatted = formatSubtitleSegments([
    {
      start: 10,
      end: 18,
      timestamp: "00:10",
      text: "Je pensais que nous pourrions partir demain matin, mais la météo annonce encore une tempête très violente."
    }
  ]);

  assert.ok(formatted.length >= 1);
  assert.equal(formatted[0].start, 10);
  assert.equal(formatted.at(-1)?.end, 18);
  for (const segment of formatted) {
    const lines = segment.text.split("\n");
    assert.ok(lines.length <= 2);
    assert.ok(lines.every((line) => line.length <= 42));
  }
});

test("keeps SRT cue line breaks", () => {
  const srt = segmentsToSrt([
    { start: 0, end: 2, timestamp: "00:00", text: "Première ligne\nDeuxième ligne" }
  ]);

  assert.match(srt, /Première ligne\nDeuxième ligne/);
});

test("parses VAD centisecond ranges and merges nearby speech only", () => {
  const detected = parseVadSpeechSegments(
    "Speech segment 0: start = 3062.00, end = 3198.00\n" +
      "Speech segment 1: start = 3220.00, end = 3400.00\n" +
      "Speech segment 2: start = 6166.00, end = 6388.00"
  );
  const windows = buildSpeechWindows(detected, 180, 0.8, 30);

  assert.deepEqual(detected[0], { start: 30.62, end: 31.98 });
  assert.deepEqual(windows, [
    { start: 30.62, end: 34 },
    { start: 61.66, end: 63.88 }
  ]);
});

test("maps cues contained in one condensed speech window back to original time", () => {
  const timeline = buildCondensedTimeline(
    [
      { start: 30, end: 32 },
      { start: 60, end: 62 }
    ],
    1.5
  );
  const mapped = mapCondensedSegments(
    [{ start: 3.6, end: 4.5, timestamp: "00:03", text: "deuxième phrase" }],
    timeline
  );

  assert.equal(mapped.length, 1);
  assert.ok(mapped[0].start >= 60 && (mapped[0].end ?? 0) <= 62);
});

test("never guesses how to split text when a cue crosses speech windows", () => {
  const timeline = buildCondensedTimeline(
    [
      { start: 30, end: 32 },
      { start: 60, end: 62 }
    ],
    1.5
  );

  assert.deepEqual(
    mapCondensedSegments(
      [{ start: 1.5, end: 4.5, timestamp: "00:01", text: "première phrase deuxième phrase" }],
      timeline
    ),
    []
  );
});

test("overlapping long-audio chunks assign every boundary cue exactly once", () => {
  const plan = buildOverlappingChunkPlan(125, 60, 1.5);
  const ownersAt = (timestamp: number) =>
    plan.filter((chunk, index) => {
      const local = timestamp - chunk.timelineOffset;
      return local >= chunk.keepStart && (index === plan.length - 1 ? local <= chunk.keepEnd : local < chunk.keepEnd);
    }).length;

  assert.equal(plan.length, 3);
  assert.equal(plan[1].timelineOffset, 58.5);
  assert.equal(ownersAt(59.99), 1);
  assert.equal(ownersAt(60), 1);
  assert.equal(ownersAt(120), 1);
});

test("removes chained duplicate and invalid cues without creating overlaps", () => {
  const formatted = formatSubtitleSegments([
    { start: 0, end: 1, timestamp: "00:00", text: "- Je l'écris, hein !" },
    { start: 1, end: 2, timestamp: "00:01", text: "Je l’écris, hein!" },
    { start: 2, end: 3, timestamp: "00:02", text: "Je l'écris, hein !" },
    { start: 5, end: 6, timestamp: "00:05", text: "Je l'écris, hein !" },
    { start: 8, end: 8, timestamp: "00:08", text: "invalid" },
    { start: 10, end: 12, timestamp: "00:10", text: "premier" },
    { start: 11, end: 13, timestamp: "00:11", text: "second" },
    { start: 20, end: 50, timestamp: "00:20", text: "short hallucination" }
  ]);

  assert.equal(formatted.filter((segment) => /écris/.test(segment.text)).length, 2);
  assert.ok(formatted.every((segment) => (segment.end ?? segment.start) > segment.start));
  assert.ok(formatted.every((segment, index) => index === 0 || segment.start >= (formatted[index - 1].end ?? 0)));
  assert.equal(formatted.find((segment) => segment.text === "short hallucination")?.end, 27);
});
