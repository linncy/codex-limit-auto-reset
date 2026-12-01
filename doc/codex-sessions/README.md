# Codex 会话归档

这份 [JSONL](rollout-2026-10-22T13-34-51-01a16552-db8e-75d3-8af4-ad37b311ee3d.jsonl) 是 2026 年 12 月 1 日导出的 Codex 会话快照。它包含 17 个轮次、18 条用户消息和 46 条助手消息，截止到归档请求处理期间。归档移除了内部指令、推理、工具调用及其输出、环境记录和账号标识，适合随仓库同步。

会话涵盖兑换故障排查、Chirpy 提醒、Docker 安装／卸载，以及将默认兑换窗口调整为到期前 2 分钟、失败后等待 20 秒重试。服务配置和运行方式见[仓库 README](../../README.md)。

## 导入并恢复

在目标机器登录 Codex 后，从仓库根目录执行以下命令。文件名及其日期目录用于定位会话，请保留。若同一 ID 已存在，导入命令会跳过复制。如果旧会话已被归档，请先在 Codex 中取消归档。

```bash
session_id=01a16552-db8e-75d3-8af4-ad37b311ee3d
archive="doc/codex-sessions/rollout-2026-10-22T13-34-51-${session_id}.jsonl"
codex_dir="${CODEX_HOME:-$HOME/.codex}"
session_dir="$codex_dir/sessions/2026/10/22"

if [ -n "$(find "$codex_dir/sessions" "$codex_dir/archived_sessions" -type f -name "*-${session_id}.jsonl" -print -quit 2>/dev/null)" ]; then
  printf 'Codex 已有会话 %s，跳过复制。\n' "$session_id"
else
  mkdir -p "$session_dir" && (umask 077; set -C; cat "$archive" > "$session_dir/${archive##*/}")
fi
```

导入成功后，在同一终端运行 `codex resume -C "$PWD" "$session_id"`。`-C` 让会话在当前检出目录继续，便于跨机器迁移。[Codex CLI 恢复命令](https://learn.chatgpt.com/docs/cli/reference#codex-resume)

已用 Codex CLI 0.172.0 的 App Server 在空白会话目录中验证恢复和消息读取。后续只需要项目背景时，也可以在新会话中让 Codex 读取归档文件。
