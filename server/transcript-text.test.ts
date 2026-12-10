import assert from "node:assert/strict";
import { test } from "node:test";
import { capitalizeSentenceStarts } from "./transcript-text.js";

test("capitalizes English sentence openings across segments", () => {
  const input = [
    { start: 0, end: 2, timestamp: "00:00:00", text: "hello world. this is a test." },
    { start: 2, end: 4, timestamp: "00:00:02", text: "another sentence! 'what now?'" }
  ];
  assert.deepEqual(capitalizeSentenceStarts(input).map((item) => item.text), [
    "Hello world. This is a test.",
    "Another sentence! 'What now?'"
  ]);
  assert.equal(input[0].text, "hello world. this is a test.");
});

test("keeps a continuation lowercase and respects a long pause", () => {
  const input = [
    { start: 0, end: 1, timestamp: "00:00:00", text: "this is" },
    { start: 1.1, end: 2, timestamp: "00:00:01", text: "still the same sentence" },
    { start: 5, end: 6, timestamp: "00:00:05", text: "a new sentence" }
  ];
  assert.deepEqual(capitalizeSentenceStarts(input).map((item) => item.text), [
    "This is", "still the same sentence", "A new sentence"
  ]);
});

test("fixes the English pronoun without treating abbreviations as sentence endings", () => {
  const input = [{ start: 0, end: 3, timestamp: "00:00:00", text: "i work in the U.S. and i travel, e.g. by train. i enjoy it." }];
  assert.equal(capitalizeSentenceStarts(input)[0].text,
    "I work in the U.S. and I travel, e.g. by train. I enjoy it.");
});
