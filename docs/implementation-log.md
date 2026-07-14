# 实施日志

## 2026-07-15

- 新增“学习笔记 / 影视字幕”任务用途；影视字幕模式跳过文本校正、知识总结和思维导图，只保留字幕处理与 TXT/SRT 导出。
- 新增逐任务对白语言选择，支持自动检测及中、英、法、日、韩、西、德、意语；Whisper 全局默认语言由中文改为自动检测。
- 将 Whisper 调用从整段缓冲改为流式子进程，解析 `--print-progress` 输出并映射为真实任务进度。
- 长音频默认按 15 分钟切片顺序转写，每片完成后合并时间偏移并写入阶段性 SRT/TXT；中止或失败时保留已完成片段。
- 新增影视字幕排版：拉丁文字每行约 42 字符、中文等 CJK 文字每行约 20 字符，每条最多两行，超长对白按原时间范围等分。
- 新增独立取消任务接口和历史列表取消按钮；取消不会像删除操作一样清理已完成的分段结果。
- 缓存键加入任务用途、语言、Whisper 模型、字幕来源模式和总结配置，避免不同处理设置错误复用结果。
- 服务启动时会将未完成的遗留任务标记为中断，避免界面永久显示“处理中”。
- 新增转录与字幕格式测试，并完成 TypeScript 类型检查和生产构建验证。

### 后续建议

- 在检查点基础上增加“从上次分段继续”按钮，目前重新创建任务仍会生成新的任务 ID。
- 增加音轨选择、VAD 模型管理、双语字幕和 VTT/ASS 导出。
- 将持续增长的 `uploads/jobs.json` 迁移到 SQLite，并为任务状态增加更完整的阶段日志与耗时指标。

## 2026-06-24

- 初始化本地视频知识总结改造。
- 确认本机已安装 `ffmpeg 8.1`，可以用于音频提取。
- 安装 `multer` 与类型定义，用于 Express 文件上传。
- 新增后端任务状态模块 `server/jobs.ts`。
- 新增视频处理模块 `server/video.ts`，负责本地目录与 `ffmpeg` 音频提取。
- 新增转写模块 `server/transcriber.ts`，预留 `whisper.cpp` 调用，并支持手动 transcript 解析。
- 扩展 `server/summarizer.ts`，新增知识视频结构化总结输出。
- 新增 `/api/jobs` 与 `/api/jobs/:jobId`，支持创建任务和轮询状态。
- 改造前端为本地视频上传工作台，支持手动 transcript、任务进度和多标签知识笔记展示。
- 使用手动 transcript 验证端到端任务流，任务可完成并返回知识总结。
- 下载 `whisper.cpp` 模型 `ggml-large-v3-turbo.bin` 到 `models/`，文件大小约 1.5GB。
- 通过 Homebrew 安装 `whisper-cpp 1.9.1`，并创建 `bin/whisper-cli` 指向 `/opt/homebrew/bin/whisper-cli`。
- 使用 whisper.cpp 官方 `jfk.wav` 样本验证本地转写链路，确认 large-v3-turbo 模型、Metal 后端、txt/srt 输出均可用。
- 为转写模块增加空音频保护，避免无音轨或空 wav 导致 `whisper-cli` 崩溃。
- 增强大模型 JSON 解析容错，处理尾逗号、代码块、截断 JSON；解析失败时降级为本地知识笔记，避免任务整体失败。
- 修复上传文件名乱码问题，针对 multipart 文件名常见 mojibake 做 UTF-8 还原。
- 增加 transcript 自然断句合并，前端展示合并后的句段，保留原始 Whisper 片段。
- 增加 transcript 导出接口：`/api/jobs/:jobId/transcript.txt` 和 `/api/jobs/:jobId/transcript.srt`，前端提供下载入口。
