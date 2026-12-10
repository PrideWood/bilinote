import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCondensedTimeline,
  buildOverlappingChunkPlan,
  buildSpeechWindows,
  cleanWhisperSegments,
  formatSubtitleSegments,
  groupSubtitleTranscript,
  mapCondensedSegments,
  mapCondensedSegmentsWithBestOverlap,
  mergeTranscriptSegments,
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

test("wraps long unbroken subtitle tokens within the line limit", () => {
  const formatted = formatSubtitleSegments([
    {
      start: 0,
      end: 12,
      timestamp: "00:00",
      text: `Visitez https://example.com/${"a".repeat(90)} maintenant`
    }
  ]);

  assert.ok(formatted.length > 1);
  assert.ok(
    formatted.every((segment) => segment.text.split("\n").every((line) => line.length <= 42))
  );
});

test("keeps SRT cue line breaks", () => {
  const srt = segmentsToSrt([
    { start: 0, end: 2, timestamp: "00:00", text: "Première ligne\nDeuxième ligne" }
  ]);

  assert.match(srt, /Première ligne\nDeuxième ligne/);
});

test("groups subtitle continuations without using playback line-width cuts", () => {
  const original = [
    { start: 34.79, end: 39.27, timestamp: "00:34", text: "What started as a guttural tribal dialect, seemingly isolated in a small island," },
    { start: 39.27, end: 44.27, timestamp: "00:39", text: "is now the language of well over a thousand million people around the world." },
    { start: 71.56, end: 76.36, timestamp: "01:11", text: "the story of the english language is an extraordinary one it has the characteristics" },
    { start: 76.36, end: 83.72, timestamp: "01:16", text: "of a bold and successful adventure tenacity luck near extinction on more than one occasion" },
    { start: 83.72, end: 89, timestamp: "01:23", text: "dazzling flexibility and an extraordinary power to absorb" },
    { start: 94, end: 98, timestamp: "01:34", text: "Today, English circles the globe. It inhabits the air we breathe." }
  ];
  const rows = groupSubtitleTranscript(original);
  assert.deepEqual(rows.map((row) => row.start).slice(0, 3), [34.79, 71.56, 94]);
  assert.equal(rows[0].text, original.slice(0, 2).map((cue) => cue.text).join(" "));
  assert.equal(rows[1].text, original.slice(2, 5).map((cue) => cue.text).join(" "));
  assert.equal(rows[1].end, 89);
  assert.equal(rows[2].text, "Today, English circles the globe.");
  assert.equal(rows[3].text, "It inhabits the air we breathe.");
  assert.equal(rows[3].start, rows[2].end);
  assert.ok(formatSubtitleSegments(original).length > rows.length);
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

test("batch retry maps a still-ambiguous cue to its largest speech overlap", () => {
  const timeline = buildCondensedTimeline(
    [
      { start: 30, end: 32 },
      { start: 60, end: 64 }
    ],
    3
  );
  const mapped = mapCondensedSegmentsWithBestOverlap(
    [{ start: 4.8, end: 7.5, timestamp: "00:04", text: "第二段中的一句话" }],
    timeline
  );

  assert.equal(mapped.length, 1);
  assert.ok(mapped[0].start >= 60 && (mapped[0].end ?? 0) <= 64);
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

test("removes repeated 30-second Whisper hallucinations", () => {
  const cleaned = cleanWhisperSegments([
    { start: 0, end: 29.98, timestamp: "00:00", text: "The End" },
    { start: 30, end: 59.98, timestamp: "00:30", text: "The End" },
    {
      start: 60,
      end: 89.98,
      timestamp: "01:00",
      text: "The United States and the United States and the United States and the United States."
    },
    { start: 90, end: 94, timestamp: "01:30", text: "真正的采访从这里开始。" }
  ]);

  assert.deepEqual(cleaned.map((segment) => segment.text), ["真正的采访从这里开始。"]);
});

test("splits long transcript cues at sentence boundaries instead of fixed 30-second blocks", () => {
  const merged = mergeTranscriptSegments([
    {
      start: 60,
      end: 90,
      timestamp: "01:00",
      text: "第一句话介绍背景。第二句话说明原因。第三句话给出结论。"
    }
  ]);

  assert.deepEqual(merged.map((segment) => segment.text), [
    "第一句话介绍背景。",
    "第二句话说明原因。",
    "第三句话给出结论。"
  ]);
  assert.ok(merged.every((segment) => (segment.end ?? segment.start) - segment.start <= 18));
  assert.ok(merged[1].start > merged[0].start);
});
