# agy-idle-compact

Zero-clutter Antigravity companion plugin that **automatically compacts idle, high-context conversations (`/compact`) in the background**, with **all controls integrated directly inside the Context Window popover**—no extra sidebar tab or separate settings page.

Built as a zero-patch companion alongside [`agy-powertools`](https://github.com/WhiteBr1ck/agy-powertools) while upstream RFC [#457](https://github.com/WhiteBr1ck/agy-powertools/issues/457) / PR [#459](https://github.com/WhiteBr1ck/agy-powertools/pull/459) is under review.

---

## Features

- **All Controls Right Inside the Context Window Popover**: Click the bottom-left context ring (`24.8%`) to toggle **Auto compact** and pick **Idle time** (`5m / 10m / 15m / 20m / 30m / 60m`) and **Threshold** (`30% / 40% / 50% / 65% / 75% / 85%`) with 1-click segmented pills—collapses to a single line when turned off.
- **Zero Extra Tabs**: Runs as a lightweight headless sidecar (`has_web_ui: false`)—never clutters your aux pane.
- **Silent Background Auto-Compaction**: Dispatches native `/compact` via Antigravity's `source: "inlineCard"` pipeline without stealing window focus, clearing your composer input, or touching unsent drafts.
- **Triple Safety Gates + Per-Turn Deduplication**: Skips running conversations, pending message edits, and conversations with an unsent draft; persists each handled turn fingerprint (`0600`) with a 15s cooldown so it never loops.
- **Auto Context Ceiling Inheritance**: Reads `agy-powertools`'s global `contextLimit` (`256K / 500K / 1M`) read-only automatically.
- **Safe & Isolated**: Zero modifications to `agy-powertools`; stores its own `0600` config/state in `~/.gemini/antigravity/plugin_data/agy-idle-compact/`.

## Prerequisites

- **Google Antigravity** (with `DevToolsActivePort` enabled, which Powertools uses)
- **[`agy-powertools`](https://github.com/WhiteBr1ck/agy-powertools)** installed as a sibling plugin under `~/.gemini/config/plugins/agy-powertools`

## Installation

```bash
git clone https://github.com/HamsteRider-m/agy-idle-compact.git ~/.gemini/config/plugins/agy-idle-compact
agy plugin list
```

Restart Antigravity (or toggle the plugin off/on in Plugin Manager), then click the bottom-left context percentage ring to see the inline **Auto compact** controls.

## Uninstall

Disable the plugin in Antigravity Plugin Manager or remove the folder:

```bash
rm -rf ~/.gemini/config/plugins/agy-idle-compact
```

---

## 中文说明

`agy-idle-compact` 是一个零冗余的 Antigravity 伴生插件（需配合 [`agy-powertools`](https://github.com/WhiteBr1ck/agy-powertools) 使用）：当对话闲置过久且上下文占用达到阈值时，在后台静默自动发送 `/compact` 压缩。

**所有设置全部直接整合在输入框下方「上下文窗口」弹窗底部**，不占侧边栏页签、无需切去后台设置页。

### 核心能力

- **纯前台一步到位**：点左下角上下文百分比圆环，在弹窗最下方直接切换开关，并一键点选 **闲置时长**（`5m / 10m / 15m / 20m / 30m / 60m`）和 **阈值**（`30% / 40% / 50% / 65% / 75% / 85%`）；关闭开关时自动收起为单行。
- **后台静默真压缩**：通过 Antigravity 原生 `source: "inlineCard"` 通道发送 `/compact`，**不抢焦点、不清空输入框、不碰草稿**；自动跳过运行中 / 编辑中 / 有未发草稿的会话，按轮次指纹持久化防重（`0600`）+ 15 秒冷却防连发。
- **自动继承上下文上限**：只读复用 Powertools 中配置的 `contextLimit`（`256K / 500K / 1M`），无需重复配置。
- **零侵入、随时可卸**：不改动 `agy-powertools` 本体，后台以无 UI 静默守护进程运行（`has_web_ui: false`），随时禁用或删除目录即可彻底下线。

### 安装与卸载

```bash
# 安装（需已安装同级 agy-powertools 插件）
git clone https://github.com/HamsteRider-m/agy-idle-compact.git ~/.gemini/config/plugins/agy-idle-compact

# 验证识别
agy plugin list

# 卸载
rm -rf ~/.gemini/config/plugins/agy-idle-compact
```

## License

[MIT](./LICENSE)
