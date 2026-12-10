import assert from "node:assert/strict";
import { test } from "node:test";
import { createZip } from "./zip.js";

test("creates a ZIP with UTF-8 filenames and intact contents", () => {
  const archive = createZip([{ name: "第1集.transcript.srt", data: "1\n00:00:00,000 --> 00:00:01,000\nHello\n" }]);
  assert.equal(archive.readUInt32LE(0), 0x04034b50);
  const nameLength = archive.readUInt16LE(26);
  const dataLength = archive.readUInt32LE(18);
  const dataStart = 30 + nameLength;
  assert.equal(archive.subarray(30, dataStart).toString(), "第1集.transcript.srt");
  assert.equal(archive.subarray(dataStart, dataStart + dataLength).toString(), "1\n00:00:00,000 --> 00:00:01,000\nHello\n");
  assert.equal(archive.readUInt32LE(archive.length - 22), 0x06054b50);
});
