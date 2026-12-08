# agy-idle-compact

Standalone Antigravity sidecar plugin that watches idle, high-context conversations and **automatically dispatches `/compact` in the background** (with optional remind-only mode) before prompt-cache drift or unexpected compaction hits.

Built as a zero-patch companion alongside [`agy-powertools`](https://github.com/WhiteBr1ck/agy-powertools) while upstream RFC [#457](https://github.com/WhiteBr1ck/agy-powertools/issues/457) / PR [#459](https://github.com/WhiteBr1ck/agy-powertools/pull/459) is under review.

---

## Features

- **Silent Background Auto-Compaction (Default)**: When an idle conversation crosses both thresholds (default **20 minutes idle** & **≥ 85% context usage**), dispatches native `/compact` silently via Antigravity's `source: "inlineCard"` message pipeline—without stealing window focus, clearing your composer input, or touching unsent drafts.
- **Triple Safety Gates + Per-Turn Deduplication**: Skips any running conversation, pending message edit, or conversation with an active unsent draft; persists each handled turn fingerprint (`0600`) with a 15s cooldown so it never loops. You can also switch to **Remind-only** mode anytime.
- **Configurable Idle & Context Thresholds**: `5 / 10 / 15 / 20 / 30 / 60 min` and `30% / 40% / 50% / 65% / 75% / 85%`.
- **Auto Context Ceiling Inheritance**: Reads `agy-powertools`'s global `contextLimit` (`256K / 500K / 1M`) read-only by default, or lets you override it in the sidecar panel.
- **Context Window Popover Quick Toggle**: Automatically injects a native-styled global toggle row (`Idle auto-compact` / `闲置自动压缩`, showing live `20m · >= 85% · Auto /compact`) at the bottom of the composer **Context Window** popover via Antigravity's local `DevToolsActivePort` CDP binding—with zero modifications to `agy-powertools` and graceful fallback when DevTools is absent.
- **Native Antigravity Aux Pane UI**:
  - Live candidate list with idle duration, token usage, and percentage.
  - One-click **Jump to conversation & copy `/compact`** (`window.sidecar.ui.toggleConversation` + clipboard).
  - **Snooze** and **Dismiss (this turn)** actions, plus live tab badge count (`Idle Compact (N)`).
  - Optional toggle to include sessions that were already idle before installation (`includeExistingSessions`).
- **macOS Desktop Notifications**: Injection-safe `osascript` notifications (`execFile` argv), deduplicated per conversation turn fingerprint.
- **Safe & Isolated**:
  - Does **not** modify `agy-powertools` files.
  - Stores settings and dismissal state in `~/.gemini/antigravity/plugin_data/agy-idle-compact/` with `0600` permissions.
  - Never interrupts running conversations, never overwrites unsent drafts, and falls back cleanly to reminder mode if CDP is unavailable.

## Prerequisites

- **Google Antigravity** (with sidecar plugins enabled)
- **[`agy-powertools`](https://github.com/WhiteBr1ck/agy-powertools)** installed as a sibling plugin under `~/.gemini/config/plugins/agy-powertools` (imported read-only for local session parsing and service config helpers)

## Installation

Clone directly into your Antigravity plugins directory:

```bash
git clone https://github.com/HamsteRider-m/agy-idle-compact.git ~/.gemini/config/plugins/agy-idle-compact
```

Then verify discovery:

```bash
agy plugin list
```

You should see `agy-idle-compact (enabled, 0.1.0)`. Open the **Idle Compact** panel from the Antigravity sidecar / aux pane.

## Uninstall (e.g. after `agy-powertools#459` merges)

Disable the plugin in Antigravity Plugin Manager or remove the folder:

```bash
rm -rf ~/.gemini/config/plugins/agy-idle-compact
```

---

## 中文说明

`agy-idle-compact` 是一个独立的 Antigravity Sidecar 伴随插件，用于在会话长时间闲置且上下文占比过高时**后台静默自动发送 `/compact` 完成压缩**（也支持切换为「仅提醒」模式），避免会话继续膨胀或命中缓存失效悬崖。

本插件完全不改动 `agy-powertools` 本体，可作为上游 [`WhiteBr1ck/agy-powertools#459`](https://github.com/WhiteBr1ck/agy-powertools/pull/459) 合并前的独立替代方案。

### 核心能力

- **后台静默真自动压缩（默认开启）**：会话同时满足「闲置时长 + 上下文占比」时，通过 Antigravity 原生 `source: "inlineCard"` 通道静默发送 `/compact`——**不抢窗口焦点、不清空输入框、不碰未发草稿**，并在运行中 / 编辑中 / 有草稿时自动跳过；每轮指纹持久化防重（`0600`）+ 15 秒节流冷却，绝不死循环。随时可在侧边栏切回「仅提醒」模式。
- **双维度阈值配置**：默认闲置 **20 分钟** 且上下文 **≥ 85%** 触发（支持 `5/10/15/20/30/60 分钟` 与 `30%–85%` 组合）。
- **自动继承上下文上限**：默认只读读取 `agy-powertools` 中配置的 `contextLimit`（如 `256K / 500K / 1M`），也可在面板中单独覆盖。
- **上下文窗口弹窗快捷开关**：自动通过本机 `DevToolsActivePort` CDP 双向桥，在底部「上下文窗口」弹窗最下方注入原生风格的全局总开关（实时显示 `闲置自动压缩`、`20m · ≥ 85% · 自动 /compact`，不改动 `agy-powertools` 本体，未开启调试端口时自动静默降级）。
- **原生侧边栏面板 + macOS 通知**：展示待压缩会话列表，支持**忽略本轮 / 稍后提醒 / 跳转会话并复制 `/compact`**，并自动更新标签页角标数量；可选开启 macOS 桌面通知及“包含安装前已闲置会话”。
- **低侵入、可随时下线**：独立配置与状态保存在 `~/.gemini/antigravity/plugin_data/agy-idle-compact/`（`0600` 权限）；待上游合并升级后，直接禁用或删除本目录即可。

### 前置依赖

- 已安装 Google Antigravity
- 同级目录已安装 [`agy-powertools`](https://github.com/WhiteBr1ck/agy-powertools)（`~/.gemini/config/plugins/agy-powertools`，仅只读复用其会话解析工具）

### 安装与卸载

```bash
# 安装
git clone https://github.com/HamsteRider-m/agy-idle-compact.git ~/.gemini/config/plugins/agy-idle-compact

# 验证插件已识别
agy plugin list

# 卸载（上游合并后）
rm -rf ~/.gemini/config/plugins/agy-idle-compact
```

## License

[MIT](./LICENSE)
