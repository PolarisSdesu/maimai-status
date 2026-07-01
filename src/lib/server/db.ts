import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import type { Location, LocationRecord, SnapshotRecord, ProvinceInfo } from "./types";

type DB = ReturnType<typeof Database>;

const DB_PATH = "data/maimai.db";

let db: DB;

export function initDB(): DB {
  mkdirSync("data", { recursive: true });

  db = new Database(DB_PATH);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  db.pragma("cache_size = -64000"); // 64 MB cache
  db.pragma("mmap_size = 268435456"); // 256 MB mmap

  db.exec(`
    CREATE TABLE IF NOT EXISTS locations (
      id TEXT PRIMARY KEY,
      province TEXT NOT NULL,
      arcade_name TEXT NOT NULL,
      address TEXT NOT NULL,
      place_id TEXT DEFAULT '',
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      is_active INTEGER DEFAULT 1
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fetched_at TEXT NOT NULL,
      total_count INTEGER NOT NULL,
      gansu_count INTEGER NOT NULL,
      added_count INTEGER DEFAULT 0,
      removed_count INTEGER DEFAULT 0,
      details TEXT NOT NULL DEFAULT '{}'
    )
  `);

  // ── 迁移：添加 removed_at 列（永久记录移除时间，不因机台重新上线而清除）──
  const hasRemovedAt = db.prepare("PRAGMA table_info(locations)").all() as { name: string }[];
  if (!hasRemovedAt.some((c) => c.name === "removed_at")) {
    db.exec(`ALTER TABLE locations ADD COLUMN removed_at TEXT`);
    // 回填已有数据：is_active=0 的行用 last_seen_at 作为 removed_at
    db.exec(`UPDATE locations SET removed_at = last_seen_at WHERE is_active = 0 AND removed_at IS NULL`);
  }

  // ── 索引 ──
  db.exec(`CREATE INDEX IF NOT EXISTS idx_locations_province_active ON locations(province, is_active)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_locations_first_seen ON locations(first_seen_at)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_locations_last_seen ON locations(last_seen_at, is_active)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_locations_arcade_name ON locations(arcade_name)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_locations_removed_at ON locations(removed_at)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_snapshots_fetched_at ON snapshots(fetched_at)`);

  return db;
}

export function getDB(): DB {
  if (!db) return initDB();
  return db;
}

/** 检查是否尚未有任何数据（首次初始化） */
export function isEmpty(): boolean {
  const d = getDB();
  const row = d.prepare("SELECT COUNT(*) as count FROM locations").get() as { count: number };
  return row.count === 0;
}

/** 用 SEGA API 数据更新本地库，返回本次变更数 */
export function updateLocations(
  data: Location[],
): { added: number; removed: number } {
  const d = getDB();
  const now = new Date().toISOString();

  const activeRows = d
    .prepare("SELECT id FROM locations WHERE is_active = 1")
    .all() as { id: string }[];

  const activeIds = new Set(activeRows.map((r) => r.id));
  const incomingIds = new Set(data.map((loc) => loc.id));

  const isInit = activeIds.size === 0;
  const toDeactivate = isInit ? [] : [...activeIds].filter((id) => !incomingIds.has(id));

  if (toDeactivate.length > 0) {
    const deactivateStmt = d.prepare(
      "UPDATE locations SET is_active = 0, last_seen_at = ?, removed_at = COALESCE(removed_at, ?) WHERE id = ?",
    );
    const deactivateAll = d.transaction((ids: string[]) => {
      for (const id of ids) deactivateStmt.run(now, now, id);
    });
    deactivateAll(toDeactivate);
  }

  let added = 0;
  const upsertStmt = d.prepare(`
    INSERT INTO locations (id, province, arcade_name, address, place_id, first_seen_at, last_seen_at, is_active)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1)
    ON CONFLICT(id) DO UPDATE SET
      province       = excluded.province,
      arcade_name    = excluded.arcade_name,
      address        = excluded.address,
      place_id       = excluded.place_id,
      last_seen_at   = excluded.last_seen_at,
      is_active      = 1
  `);

  const upsertAll = d.transaction((locs: Location[]) => {
    for (const loc of locs) {
      const existing = d
        .prepare("SELECT first_seen_at FROM locations WHERE id = ?")
        .get(loc.id) as { first_seen_at: string } | undefined;

      const firstSeen = existing ? existing.first_seen_at : now;
      if (!existing && !isInit) added++;

      upsertStmt.run(
        loc.id,
        loc.province,
        loc.arcadeName,
        loc.address,
        loc.placeId,
        firstSeen,
        now,
      );
    }
  });

  upsertAll(data);

  return { added, removed: toDeactivate.length };
}

/** 记录一次快照 */
export function recordSnapshot(
  allData: Location[],
  addedCount: number,
  removedCount: number,
): void {
  const d = getDB();
  const gansuData = allData.filter((loc) => loc.province === "甘肃");
  const details = JSON.stringify(gansuData);

  d.prepare(
    `INSERT INTO snapshots (fetched_at, total_count, gansu_count, added_count, removed_count, details)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    new Date().toISOString(), allData.length, gansuData.length, addedCount, removedCount, details,
  );
}

// ── Province-aware queries ──

/** 所有有活跃机台的省份及其数量，按数量降序 */
export function getAllProvinces(): ProvinceInfo[] {
  const d = getDB();
  return d
    .prepare(
      "SELECT province, COUNT(*) as count FROM locations WHERE is_active = 1 GROUP BY province ORDER BY count DESC",
    )
    .all() as ProvinceInfo[];
}

/** 按省份获取活跃机台，"全国" 返回全部 */
export function getActiveLocationsByProvince(province: string): LocationRecord[] {
  const d = getDB();
  if (province === "全国") {
    return d
      .prepare("SELECT * FROM locations WHERE is_active = 1 ORDER BY province, arcade_name")
      .all() as LocationRecord[];
  }
  return d
    .prepare("SELECT * FROM locations WHERE is_active = 1 AND province = ? ORDER BY arcade_name")
    .all(province) as LocationRecord[];
}

/** 今日变更：新增只看今天，移除回溯 7 天（使用 removed_at 永久记录）。 */
export function getTodayChangesByProvince(province: string): { added: number; removed: number } {
  const d = getDB();
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const todayISO = today.toISOString();

  const recent = new Date(today);
  recent.setDate(recent.getDate() - 7);
  const recentISO = recent.toISOString();

  const provinceFilter = province === "全国" ? "1=1" : "province = ?";
  const params = province === "全国" ? [] : [province];

  const addedRow = d
    .prepare(
      `SELECT COUNT(*) as count FROM locations WHERE is_active = 1 AND first_seen_at >= ? AND ${provinceFilter}`,
    )
    .get(todayISO, ...params) as { count: number };

  const removedRow = d
    .prepare(
      `SELECT COUNT(*) as count FROM locations WHERE removed_at >= ? AND ${provinceFilter}`,
    )
    .get(recentISO, ...params) as { count: number };

  return { added: addedRow.count, removed: removedRow.count };
}

export function getActiveLocations(): LocationRecord[] {
  return getActiveLocationsByProvince("全国");
}

/** 今天新增的机台（first_seen_at 在今天） */
export function getTodayNewLocations(): LocationRecord[] {
  const d = getDB();
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return d
    .prepare(
      "SELECT * FROM locations WHERE is_active = 1 AND first_seen_at >= ? ORDER BY first_seen_at DESC",
    )
    .all(today.toISOString()) as LocationRecord[];
}

/** 汇总今天所有快照的变更数 */
export function getTodayChanges(): { added: number; removed: number } {
  const d = getDB();
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const rows = d
    .prepare(
      `SELECT COALESCE(SUM(added_count), 0) as added, COALESCE(SUM(removed_count), 0) as removed
       FROM snapshots WHERE fetched_at >= ?`,
    )
    .all(today.toISOString()) as { added: number; removed: number }[];
  return rows[0] ?? { added: 0, removed: 0 };
}

/** 近期变更的机台名称（新增只看今天 + 移除回溯 7 天，使用 removed_at 永久记录） */
export function getTodayChangedMachines(province: string): {
  added: { province: string; arcade_name: string }[];
  removed: { province: string; arcade_name: string }[];
} {
  const d = getDB();
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const todayISO = today.toISOString();

  const recent = new Date(today);
  recent.setDate(recent.getDate() - 7);
  const recentISO = recent.toISOString();

  const provFilter = province === "全国" ? "1=1" : "province = ?";
  const params = province === "全国" ? [] : [province];

  const added = d
    .prepare(
      `SELECT province, arcade_name FROM locations WHERE is_active = 1 AND first_seen_at >= ? AND ${provFilter} ORDER BY first_seen_at DESC LIMIT 20`,
    )
    .all(todayISO, ...params) as { province: string; arcade_name: string }[];

  const removed = d
    .prepare(
      `SELECT province, arcade_name FROM locations WHERE removed_at >= ? AND ${provFilter} ORDER BY removed_at DESC LIMIT 20`,
    )
    .all(recentISO, ...params) as { province: string; arcade_name: string }[];

  return { added, removed };
}

export function getLatestSnapshot(): SnapshotRecord | null {
  const d = getDB();
  return d
    .prepare("SELECT * FROM snapshots ORDER BY fetched_at DESC LIMIT 1")
    .get() as SnapshotRecord | undefined ?? null;
}

export function getTotalLocationCount(): number {
  const d = getDB();
  const row = d.prepare("SELECT COUNT(*) as count FROM locations WHERE is_active = 1").get() as
    | { count: number }
    | undefined;
  return row?.count ?? 0;
}

export function getSnapshots(limit = 30): SnapshotRecord[] {
  const d = getDB();
  return d
    .prepare("SELECT * FROM snapshots ORDER BY fetched_at DESC LIMIT ?")
    .all(limit) as SnapshotRecord[];
}

/** 日历热力图：某月每天的新增/移除数。
 *  合并两个数据源取 MAX：
 *  1. locations 表（有省份粒度，移除使用 removed_at 永久记录）
 *  2. snapshots 表（仅全国汇总，恢复历史已丢失的移除数据） */
export function getCalendarByProvince(
  year: number,
  month: number,
  province: string,
): { date: string; added: number; removed: number }[] {
  const d = getDB();
  const start = `${year}-${String(month).padStart(2, "0")}-01`;
  const endMonth = month === 12 ? 1 : month + 1;
  const endYear = month === 12 ? year + 1 : year;
  const end = `${endYear}-${String(endMonth).padStart(2, "0")}-01`;

  const provFilter = province === "全国" ? "1=1" : "province = ?";
  const provParams = province === "全国" ? [] : [province];

  // 数据源 1：locations 表（有省份粒度，使用 removed_at）
  const rows = d
    .prepare(
      `SELECT d, COALESCE(SUM(a), 0) as added, COALESCE(SUM(r), 0) as removed FROM (
         SELECT DATE(first_seen_at) as d, 1 as a, 0 as r
         FROM locations
         WHERE first_seen_at >= ? AND first_seen_at < ? AND ${provFilter}
         UNION ALL
         SELECT DATE(removed_at) as d, 0 as a, 1 as r
         FROM locations
         WHERE removed_at IS NOT NULL AND removed_at >= ? AND removed_at < ? AND ${provFilter}
       ) GROUP BY d ORDER BY d`,
    )
    .all(
      start, end, ...provParams,
      start, end, ...provParams,
    ) as { d: string; added: number; removed: number }[];

  const merged = new Map<string, { added: number; removed: number }>();
  for (const r of rows) merged.set(r.d, { added: r.added, removed: r.removed });

  // 数据源 2：snapshots 表（仅全国汇总，恢复被覆盖的历史数据）
  if (province === "全国") {
    const snapRows = d
      .prepare(
        `SELECT DATE(fetched_at) as d, COALESCE(SUM(added_count), 0) as added, COALESCE(SUM(removed_count), 0) as removed
         FROM snapshots
         WHERE fetched_at >= ? AND fetched_at < ?
         GROUP BY DATE(fetched_at)`,
      )
      .all(start, end) as { d: string; added: number; removed: number }[];

    for (const sr of snapRows) {
      const existing = merged.get(sr.d);
      if (existing) {
        existing.added = Math.max(existing.added, sr.added);
        existing.removed = Math.max(existing.removed, sr.removed);
      } else {
        merged.set(sr.d, { added: sr.added, removed: sr.removed });
      }
    }
  }

  return Array.from(merged.entries())
    .map(([date, counts]) => ({ date, ...counts }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

/** 搜索机台：按名称、地址、省份模糊匹配，全国范围 */
export function searchLocations(query: string): LocationRecord[] {
  const d = getDB();
  const pattern = `%${query}%`;
  return d
    .prepare(
      `SELECT * FROM locations WHERE is_active = 1 AND (arcade_name LIKE ? OR address LIKE ? OR province LIKE ?) ORDER BY province, arcade_name LIMIT 100`,
    )
    .all(pattern, pattern, pattern) as LocationRecord[];
}

/** 获取指定日期某省份的机台变更列表（含完整记录）。
 *  移除使用 removed_at（永久记录），不依赖 is_active。 */
export function getChangedMachinesByDate(
  dateStr: string,
  province: string,
): {
  added: LocationRecord[];
  removed: LocationRecord[];
  isInit: boolean;
} {
  const d = getDB();
  const provFilter = province === "全国" ? "1=1" : "province = ?";

  const earliest = d
    .prepare("SELECT DATE(MIN(first_seen_at)) as d FROM locations")
    .get() as { d: string } | undefined;
  const isInit = earliest?.d === dateStr;

  const added = d
    .prepare(
      `SELECT * FROM locations WHERE DATE(first_seen_at) = ? AND ${provFilter} ORDER BY arcade_name LIMIT 200`,
    )
    .all(dateStr, ...(province === "全国" ? [] : [province])) as LocationRecord[];

  const removed = d
    .prepare(
      `SELECT * FROM locations WHERE DATE(removed_at) = ? AND ${provFilter} ORDER BY arcade_name LIMIT 200`,
    )
    .all(dateStr, ...(province === "全国" ? [] : [province])) as LocationRecord[];

  return { added, removed, isInit };
}
