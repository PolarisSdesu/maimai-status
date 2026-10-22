#!/usr/bin/env node
/**
 * 数据库维护脚本：备份 → 对齐索引 → 回收空闲页(VACUUM) → 完整性检查
 *
 * 用法（建议先 pm2 stop maimai-update，避免 VACUUM 时锁等待）：
 *   node scripts/optimize-db.mjs               # 默认 data/maimai.db
 *   node scripts/optimize-db.mjs path/to.db
 *
 * 为什么需要它：DROP TABLE snapshots 只把页面放回 freelist，并不会缩小文件。
 * 服务器上的库有 1623/1993 页是空闲页，VACUUM 后可从 8 MB 降到约 1.2 MB。
 */
import Database from "better-sqlite3";
import { existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";

const dbPath = path.resolve(process.argv[2] ?? "data/maimai.db");
if (!existsSync(dbPath)) {
  console.error(`[optimize] 找不到数据库: ${dbPath}`);
  process.exit(1);
}

const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(2)} MB`;
const backupDir = path.join(path.dirname(dbPath), "backups");
mkdirSync(backupDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const backupPath = path.join(backupDir, `maimai-${stamp}.db`);

const db = new Database(dbPath);
db.pragma("busy_timeout = 10000");

const beforeSize = statSync(dbPath).size;
const beforePages = db.pragma("page_count", { simple: true });
const beforeFree = db.pragma("freelist_count", { simple: true });

console.log(`[optimize] 数据库: ${dbPath}`);
console.log(`[optimize] 优化前: ${mb(beforeSize)} / ${beforePages} 页，其中 ${beforeFree} 页空闲`);

try {
  // 用 SQLite 在线备份 API，避免直接拷贝正在写入的 .db/.wal
  await db.backup(backupPath);
  console.log(`[optimize] 已备份: ${backupPath}`);

  // 与 src/lib/server/db.ts 的 initDB 保持一致（幂等）
  db.exec(`
    DROP INDEX IF EXISTS idx_locations_province_active;
    DROP INDEX IF EXISTS idx_locations_last_seen;
    DROP INDEX IF EXISTS idx_locations_arcade_name;
    CREATE INDEX IF NOT EXISTS idx_locations_first_seen ON locations(first_seen_at);
    CREATE INDEX IF NOT EXISTS idx_locations_removed_at ON locations(removed_at);
    CREATE INDEX IF NOT EXISTS idx_locations_active_prov_firstseen ON locations(is_active, province, first_seen_at);
    CREATE INDEX IF NOT EXISTS idx_locations_active_prov_name ON locations(is_active, province, arcade_name);
  `);

  db.exec("VACUUM");
  // VACUUM 的结果可能还在 WAL 里，checkpoint 后才真正截断主库文件
  db.pragma("wal_checkpoint(TRUNCATE)");
  db.pragma("optimize");

  const integrity = db.pragma("integrity_check", { simple: true });
  const afterSize = statSync(dbPath).size;
  const afterPages = db.pragma("page_count", { simple: true });
  const afterFree = db.pragma("freelist_count", { simple: true });
  const rows = db.prepare("SELECT COUNT(*) AS c FROM locations").get();

  console.log(`[optimize] 优化后: ${mb(afterSize)} / ${afterPages} 页，其中 ${afterFree} 页空闲`);
  console.log(`[optimize] 回收空间: ${mb(beforeSize - afterSize)}`);
  console.log(`[optimize] 记录数: ${rows.c}，完整性检查: ${integrity}`);
  if (integrity !== "ok") process.exitCode = 1;
} catch (err) {
  console.error(
    `[optimize] 失败: ${err instanceof Error ? err.message : err}\n` +
      `[optimize] 如果提示 database is locked，请先停止应用再重试。`,
  );
  process.exitCode = 1;
} finally {
  db.close();
}
