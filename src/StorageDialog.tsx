import { useEffect, useRef, useState } from "react";
import type { StoragePolicy, Preview } from "../server/storage-types";

function size(bytes: number) {
  const i = bytes ? Math.min(4, Math.floor(Math.log(bytes) / Math.log(1024))) : 0;
  return `${Number((bytes / 1024 ** i).toFixed(2))} ${["B", "KB", "MB", "GB", "TB"][i]}`;
}

async function request(action: "preview" | "save" | "clean", policy?: StoragePolicy, token?: string) {
  const response = await fetch("/api/storage/" + action, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ policy, token })
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? response.statusText);
  return data;
}

export function StorageDialog({ language, onClose, onClean }: {
  language: "zh" | "en";
  onClose: () => void;
  onClean: () => void;
}) {
  const zh = language === "zh";
  const dialog = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const policy = data?.policy;
  const dirty = JSON.stringify(policy) !== JSON.stringify(data?.saved);

  async function refresh(next?: StoragePolicy) {
    setError("");
    setMessage("");
    setBusy(true);
    setConfirm(false);
    try {
      setData(await request("preview", next));
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    let ignore = false;
    request("preview").then(result => { if (!ignore) setData(result); })
      .catch(err => { if (!ignore) setError(String(err)); });
    return () => { ignore = true; el.close(); };
  }, []);

  async function apply(action: "save" | "clean") {
    if (!data) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const result = await request(action, policy, data.preview.token);
      if (action === "save") {
        setData(result);
        setMessage(zh ? "已保存设置。本次未删除文件。" : "Settings saved. No files deleted.");
      } else {
        onClean();
        setData(undefined);
        setMessage(zh ? `已清理 ${result.count} 个文件，释放 ${size(result.bytes)}。` :
          `Removed ${result.count} files and freed ${size(result.bytes)}.`);
        if (result.failed) setError(zh ? `${result.failed} 个文件未能清理。` : `${result.failed} files could not be removed.`);
        setData(await request("preview"));
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  }

  const groups = [
    ["videos", "videoDays", zh ? "上传的音视频副本" : "Uploaded media"],
    ["audio", "audioDays", zh ? "提取的音频和切片" : "Extracted audio and chunks"],
    ["failed", "failedDays", zh ? "失败或取消的任务" : "Failed or cancelled jobs"],
    ["orphan", "orphanDays", zh ? "无任务关联的媒体" : "Unlinked media"]
  ] as const;
  const usage = data?.preview.usage;
  const total = usage ? usage.videos + usage.audio + usage.other : 0;
  const labels = { videos: zh ? "上传文件" : "Uploads", audio: zh ? "处理音频" : "Audio", other: zh ? "其他数据" : "Other" };

  return (
    <dialog className="dependency-dialog storage-dialog" aria-labelledby="storage-title" ref={dialog}
      onCancel={event => { event.preventDefault(); if (!busy) confirm ? setConfirm(false) : onClose(); }}>
      <header>
        <h2 id="storage-title">{zh ? "存储管理" : "Storage management"}</h2>
        <button aria-label={zh ? "关闭" : "Close"} disabled={busy} onClick={onClose} type="button">×</button>
      </header>
      {data && usage && policy ? <>
        <div className="storage-overview">
          <div className="storage-line">
            <span>{zh ? "本地任务文件" : "Local job files"}</span>
            <strong>{size(total)}</strong>
          </div>
          <div className="storage-bar" aria-hidden="true">
            {Object.entries(usage).map(([key, value]) => <span key={key} className={key} style={{ width: (total ? value / total * 100 : 0) + "%" }} />)}
          </div>
          <div className="storage-legend">
            {(["videos", "audio", "other"] as const).map(key => <span key={key}><i className={key} />{labels[key]} {size(usage[key])}</span>)}
          </div>
        </div>
        <label className="storage-line">
          <strong>{zh ? "自动清理" : "Automatic cleanup"}</strong>
          <input type="checkbox" role="switch" checked={policy.enabled} disabled={busy || confirm}
            onChange={e => void refresh({ ...policy, enabled: e.target.checked })} />
        </label>
        <p>{zh ? "开启并保存后，服务在启动时和运行期间每 24 小时清理一次。保留期从任务或文件最近一次更新开始算。"
          : "Once enabled, cleanup runs on startup and every 24 hours. Retention starts at the latest job or file update."}</p>
        <div className="storage-rules">
          <div className="storage-rule">
            <span>{zh ? "文件类别" : "Category"}</span>
            <span>{zh ? "保留时间" : "Keep for"}</span>
            <span>{zh ? "可清理" : "Eligible"}</span>
          </div>
          {groups.map(([key, field, label]) => {
            const group = data.preview.groups[key];
            return <div className="storage-rule" key={key}>
              <label htmlFor={field}>{label}</label>
              <select id={field} disabled={busy || confirm} value={policy[field]}
                onChange={e => void refresh({ ...policy, [field]: Number(e.target.value) })}>
                {[...new Set([1, 3, 7, 14, 30, 60, 90, 180, 365, policy[field]])].sort((a, b) => a - b).map(days =>
                  <option key={days} value={days}>{days === 1 ? (zh ? "24 小时" : "24 hours") : days + (zh ? " 天" : " days")}</option>)}
              </select>
              <span>{size(group.bytes)}<small>{group.count} {zh ? "个文件" : "files"}</small></span>
            </div>;
          })}
        </div>
        <div className="storage-line">
          <strong>{zh ? `预计清理 ${data.preview.count} 个文件` : `${data.preview.count} eligible files`}</strong>
          <strong>{size(data.preview.bytes)}</strong>
        </div>
        <p>{zh ? "保留历史、字幕、转录、笔记和缓存。清理上传副本后，项目内将无法回放该文件，失败任务需重新上传。"
          : "History, subtitles, transcripts, notes and cache are kept. Removing uploads disables local playback and requires re-upload for retries."}</p>
        {confirm && <strong className="storage-warning">{zh ? "立即永久删除上述过期媒体文件？此操作无法撤销。" : "Permanently delete the eligible media files? This cannot be undone."}</strong>}
      </> : !error && <p>{zh ? "正在统计…" : "Calculating…"}</p>}
      {message && <strong role="status">{message}</strong>}
      {error && <span role="alert" className="storage-warning">{error}</span>}
      <div className="confirm-actions">
        {confirm ? <>
          <button className="ghost-button" disabled={busy} onClick={() => setConfirm(false)}>{zh ? "取消" : "Cancel"}</button>
          <button className="danger-button" disabled={busy} onClick={() => void apply("clean")}>{zh ? "确认清理" : "Delete files"}</button>
        </> : <>
          <button className="ghost-button" disabled={busy || (!data && !error)} onClick={() => void refresh()}>{zh ? "刷新" : "Refresh"}</button>
          {dirty ? <button className="edit-button" disabled={busy || !!error} onClick={() => void apply("save")}>
            {policy?.enabled ? (zh ? "保存并启用自动清理" : "Save and enable cleanup") : (zh ? "保存设置" : "Save settings")}
          </button> : <button className="edit-button" disabled={busy || !data?.preview.count || !!error}
            onClick={() => { setMessage(""); setConfirm(true); }}>{zh ? "立即清理" : "Clean now"}</button>}
        </>}
      </div>
    </dialog>
  );
}
