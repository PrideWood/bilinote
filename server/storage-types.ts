export interface StoragePolicy {
  enabled: boolean;
  videoDays: number;
  audioDays: number;
  failedDays: number;
  orphanDays: number;
}

export interface Preview {
  saved: StoragePolicy;
  policy: StoragePolicy;
  preview: {
    usage: { videos: number; audio: number; other: number };
    groups: Record<"videos" | "audio" | "failed" | "orphan", { count: number; bytes: number }>;
    bytes: number;
    count: number;
    token: string;
  };
}
