import type { TranscriptSegment } from "./jobs.js";

// Keep capitalization consistent across cue boundaries without changing timing or wording.
export function capitalizeSentenceStarts(segments: TranscriptSegment[]): TranscriptSegment[] {
  let atSentenceStart = true;
  let previousEnd: number | undefined;
  return segments.map((segment) => {
    if (previousEnd !== undefined && segment.start - previousEnd > 1.8) atSentenceStart = true;
    const characters = [...segment.text.replace(/\bi\b(?!\.[A-Za-z])/gu, "I")];
    for (let index = 0; index < characters.length; index += 1) {
      const character = characters[index];
      if (atSentenceStart) {
        if (/\s|["'“”‘’（()\[\]{}]/u.test(character)) continue;
        if (/[a-z]/u.test(character)) characters[index] = character.toUpperCase();
        if (/\p{L}|\p{N}/u.test(character)) atSentenceStart = false;
      }
      if (/[.!?。！？]/u.test(character)) {
        const next = characters[index + 1];
        const abbreviation = character === "." && /\b(?:Mr|Mrs|Ms|Dr|Prof|St|Jr|Sr|vs|etc|e\.g|i\.e|U\.S|U\.K)\.$/iu
          .test(characters.slice(0, index + 1).join(""));
        atSentenceStart = !abbreviation && (next === undefined || /\s|["'”’）)\]}]/u.test(next));
      }
    }
    previousEnd = segment.end ?? segment.start;
    return { ...segment, text: characters.join("") };
  });
}
