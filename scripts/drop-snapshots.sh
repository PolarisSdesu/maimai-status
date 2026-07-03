#!/bin/bash
# 删除 maimai.db 中的 snapshots 表
# 用法: 在项目根目录执行 bash scripts/drop-snapshots.sh

set -e

DB="data/maimai.db"

if [ ! -f "$DB" ]; then
  echo "错误: 找不到 $DB"
  exit 1
fi

echo "=== 当前 snapshots 表信息 ==="
sqlite3 "$DB" "SELECT COUNT(*) AS row_count FROM snapshots;"
sqlite3 "$DB" "SELECT * FROM snapshots ORDER BY fetched_at DESC LIMIT 3;"

echo ""
echo "=== 删除 snapshots 表 ==="
sqlite3 "$DB" "DROP TABLE IF EXISTS snapshots;"

echo "完成: snapshots 表已删除"
