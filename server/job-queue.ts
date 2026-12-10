import path from "node:path";

let queueTail: Promise<void> = Promise.resolve();

export function enqueueJob(run: () => Promise<void>): Promise<void> {
  const next = queueTail.then(run);
  queueTail = next.catch(() => undefined);
  return next;
}

export function sortBatchFiles<T extends { originalname: string }>(files: T[]): T[] {
  const numbered = files.map((file) => {
    const stem = path.parse(file.originalname).name;
    const episode = stem.match(/第\s*(\d+)\s*[集期章节部]/u)?.[1]
      ?? stem.match(/(?:^|[^a-z])(?:episode|ep|part|pt|p)\s*[-_. ]*(\d+)(?!\d)/iu)?.[1];
    const withoutResolution = stem.replace(/\b(?:480|720|1080|2160|4320)p\b/giu, "");
    const fallback = [...withoutResolution.matchAll(/\d+/g)].at(-1)?.[0];
    const number = episode ?? fallback;
    return { file, number: number ? BigInt(number) : null };
  });
  if (numbered.some((item) => item.number === null)) {
    return files;
  }
  return numbered
    .map((item, index) => ({ ...item, index }))
    .sort((left, right) => {
      const a = left.number!;
      const b = right.number!;
      return a < b ? -1 : a > b ? 1 : left.index - right.index;
    })
    .map((item) => item.file);
}
