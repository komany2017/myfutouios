#!/usr/bin/env bash
# 腹透康同步服务数据备份
# 由 futou-sync-backup.timer 每天触发，也可手工执行
set -euo pipefail

SRC_DIR="/opt/futou-sync/data"
BACKUP_DIR="/var/backups/futou-sync"
KEEP=14          # 保留最近多少份
umask 077

# 同一时间只允许一个实例，避免定时任务和手工执行撞车
exec 9>/var/lock/futou-sync-backup.lock
flock -n 9 || { echo "已有备份任务在运行，跳过"; exit 0; }

[ -d "$SRC_DIR" ] || { echo "数据目录不存在：$SRC_DIR" >&2; exit 1; }
install -d -m 700 "$BACKUP_DIR"

stamp="$(date +%Y%m%d_%H%M%S)"
target="$BACKUP_DIR/futou-sync-data-$stamp.tar.gz"
tmp="$BACKUP_DIR/.tmp-$stamp.tar.gz"

# 打个快照再打包，缩小写入与读取的竞态窗口；-C 保证包内是 data/ 顶层目录
tar -czf "$tmp" -C "$(dirname "$SRC_DIR")" "$(basename "$SRC_DIR")"
mv "$tmp" "$target"

# 校验压缩包可读，坏了就报错并保留现场
tar -tzf "$target" >/dev/null || { echo "备份校验失败：$target" >&2; exit 1; }

# 按份数清理，只留最近 KEEP 份
mapfile -t old < <(ls -1t "$BACKUP_DIR"/futou-sync-data-*.tar.gz 2>/dev/null | tail -n +$((KEEP + 1)) || true)
for f in "${old[@]:-}"; do
    [ -n "$f" ] && rm -f "$f"
done

size="$(du -h "$target" | cut -f1)"
count="$(ls -1 "$BACKUP_DIR"/futou-sync-data-*.tar.gz 2>/dev/null | wc -l)"
echo "备份完成：$target（$size），当前共 $count 份，保留上限 $KEEP 份"
