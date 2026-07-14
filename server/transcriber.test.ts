import assert from "node:assert/strict";
import test from "node:test";
import { formatSubtitleSegments, parseSubtitleText, segmentsToSrt } from "./transcriber.js";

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
