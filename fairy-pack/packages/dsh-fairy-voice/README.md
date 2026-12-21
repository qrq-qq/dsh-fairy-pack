# dsh-fairy-voice

Fairy 语音回复：回复下方播放按钮 + 自动朗读，桥接本地 GPT-SoVITS。

## 配置在哪

优先级：`~/.dsh/fairy-voice/voice.config.json` → 包内 `voice.config.json` → 内置默认值。
自举成功后插件会把最终配置写回前者，之后改那一份就够，升级插件不会丢。

## 两种接法

### A. 自带运行时（推荐给分发）

在 `voice.config.json` 里打开 `runtime`：

```json
"runtime": {
  "enabled": true,
  "url": "https://your.host/fairy-runtime.zip",
  "sha256": "…",
  "root": "C:/Users/you/.dsh/fairy-voice/runtime",
  "modelRoot": ""
}
```

运行时 zip 根目录必须放 `fairy-runtime.json`：

```json
{
  "python": "python/python.exe",
  "apiScript": "GPT-SoVITS/api_v2.py",
  "serviceDir": "GPT-SoVITS",
  "bertPath": "GPT-SoVITS/GPT_SoVITS/pretrained_models/chinese-roberta-wwm-ext-large",
  "hubertPath": "GPT-SoVITS/GPT_SoVITS/pretrained_models/chinese-hubert-base",
  "nltkData": "",
  "model": { "url": "https://your.host/fairy-model.zip", "sha256": "…" }
}
```

模型 zip 根目录放 `fairy-model.json`：`{ "t2sWeights": "...", "vitsWeights": "...", "refAudio": "...", "refText": "..." }`。
清单里的路径一律相对各自 zip 根目录；首次启动会自动下载、校验、解包、回写配置，之后不再联网。

一键安装包还内置了 `assets/fairy-model.zip`：运行时清单就绪后，若模型目录里还没有 `fairy-model.json`，自举会先校验这份模型（与清单的 `model.sha256` 一致）并直接解包，不访问网络。已有模型不会被覆盖；没有内置文件的轻量包仍按上面的 `model.url` 下载。

一键安装包同时内置运行时分卷 `assets/fairy-runtime.zip.part01`、`part02`：运行时目录缺少 `fairy-runtime.json` 时，按顺序流式拼成 `runtime.zip`，核对 `runtime.sha256`（与上面 `voice.config.json` 的运行时哈希一致）后离线解包，不访问网络。已有运行时会被直接复用；没有内置分卷的轻量包才按 `runtime.url` 下载。

### B. 已有运行时

直接把 `python`、`apiScript`、`serviceDir`、`bertPath`、`hubertPath`、`t2sWeights`、`vitsWeights`、`refAudio`、`refText` 填成绝对路径，`autoStart` 改 `true`。

## 说明

- 开关在哪：`语音`（总开关）、`音量`、`自动朗读` 三行在一块 124px 的卡片里，挂在输入区灰底带右端、跟输入框顶部对齐；切会话、被审批卡片占用、或被提问卡（`ask_user_question` 的选项卡）占用时自动让位。提问卡那条此前会把卡片甩到窗口左上角，1.0.2 起与审批一致：整张隐藏，问题答完再出现。
- 轻量 npm 包不携带模型权重与运行时；需要开箱即用、无需联网下载的分发请用带 `assets/fairy-model.zip` 和 `assets/fairy-runtime.zip.part*` 的一键安装包。
- 解包走内置实现（stored/deflate），不依赖系统 unzip 或 PowerShell。
- 下载与解包日志写在 `~/.dsh/fairy-voice/service.log`。
