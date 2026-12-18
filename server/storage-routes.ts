import { Router } from "express";
import { day, executeCleanup, parsePolicy, planCleanup, readPolicy, savePolicy, scanStorage,
  type StorageState } from "./storage.js";

export function storageManager(root: string, getState: () => StorageState) {
  const router = Router();
  let running = false;

  async function scheduledCleanup() {
    if (running) return;
    running = true;
    try {
      const policy = await readPolicy(root);
      if (!policy.enabled) return;
      const plan = planCleanup(await scanStorage(root), policy, getState());
      const result = executeCleanup(root, plan.candidates);
      if (result.count || result.failed) console.log("自动清理", result);
    } catch (error) {
      console.warn("已跳过自动清理", error);
    } finally {
      running = false;
    }
  }

  router.use((req, res, next) => {
    const origin = req.get("origin");
    if (origin && origin !== `${req.protocol}://${req.get("host")}`) {
      return res.status(403).json({ error: "请通过本地应用管理存储" });
    }
    res.set("Cache-Control", "no-store");
    next();
  });

  router.post("/:action", async (req, res) => {
    const { action } = req.params;
    if (!["preview", "save", "clean"].includes(action)) return res.sendStatus(404);
    if (running) return res.status(409).json({ error: "正在清理或保存，请稍后重试" });
    const write = action !== "preview";
    if (write) running = true;
    try {
      const saved = await readPolicy(root);
      const policy = action === "preview" && req.body?.policy === undefined ? saved : parsePolicy(req.body?.policy);
      if (!policy) return res.status(400).json({ error: "保留时间必须为 1 到 365 天的整数" });
      const { candidates, preview } = planCleanup(await scanStorage(root), policy, getState());
      if (!write) return res.json({ saved, policy, preview });
      if (req.body.token !== preview.token ||
          (action === "clean" && JSON.stringify(saved) !== JSON.stringify(policy))) {
        return res.status(409).json({ error: "文件或设置已变化，请刷新预览并重新确认" });
      }
      if (action === "save") {
        await savePolicy(root, policy);
        return res.json({ saved: policy, policy, preview });
      }
      return res.json(executeCleanup(root, candidates));
    } catch (error) {
      console.warn("存储管理失败", error);
      return res.status(500).json({ error: "无法核对任务历史或存储目录，请检查服务日志" });
    } finally {
      if (write) running = false;
    }
  });

  function start() {
    void scheduledCleanup();
    return setInterval(scheduledCleanup, day).unref();
  }
  return { router, start, scheduledCleanup };
}
