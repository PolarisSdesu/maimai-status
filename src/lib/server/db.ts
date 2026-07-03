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

  db.exec(`
    CREATE TABLE IF NOT EXISTS page_views (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      count INTEGER DEFAULT 0
    )
  `);
  db.exec(`INSERT OR IGNORE INTO page_views (id, count) VALUES (1, 0)`);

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
  db.exec(`CREATE INDEX IF NOT EXISTS idx_locations_active_prov_firstseen ON locations(is_active, province, first_seen_at)`);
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

  // Pre-fetch all existing IDs → first_seen_at to avoid N+1 inside transaction (fix 1)
  const existingRows = d
    .prepare("SELECT id, first_seen_at FROM locations")
    .all() as { id: string; first_seen_at: string }[];
  const existingMap = new Map(existingRows.map((r) => [r.id, r.first_seen_at]));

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
      const firstSeen = existingMap.get(loc.id) ?? now;
      if (!existingMap.has(loc.id) && !isInit) added++;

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

/** 今日变更：新增和移除均只看今天（使用 removed_at 永久记录，单查询合并 COUNT）(fix 4) */
export function getTodayChangesByProvince(province: string): { added: number; removed: number } {
  const d = getDB();
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const todayISO = today.toISOString();

  const provinceFilter = province === "全国" ? "1=1" : "province = ?";
  const params = province === "全国" ? [] : [province];

  const row = d
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN is_active = 1 AND first_seen_at >= ? THEN 1 ELSE 0 END), 0) as added,
         COALESCE(SUM(CASE WHEN removed_at >= ? THEN 1 ELSE 0 END), 0) as removed
       FROM locations WHERE ${provinceFilter}`,
    )
    .get(todayISO, todayISO, ...params) as { added: number; removed: number };

  return { added: row.added, removed: row.removed };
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

/** 近期变更的机台名称（新增和移除均只看今天，使用 removed_at 永久记录） */
export function getTodayChangedMachines(province: string): {
  added: { province: string; arcade_name: string }[];
  removed: { province: string; arcade_name: string }[];
} {
  const d = getDB();
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const todayISO = today.toISOString();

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
    .all(todayISO, ...params) as { province: string; arcade_name: string }[];

  return { added, removed };
}

/** 今日移除机台（全国，不限量），供前端按省份过滤计算 removed 计数 */
export function getTodayRemovedProvinces(): { province: string }[] {
  const d = getDB();
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const todayISO = today.toISOString();

  return d
    .prepare("SELECT province FROM locations WHERE removed_at >= ?")
    .all(todayISO) as { province: string }[];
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

/** 日历热力图：某月每天的新增/移除数（从 locations 表按省份过滤）。
 *  移除使用 removed_at（永久记录），不依赖 is_active。 */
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

  return rows.map((r) => ({ date: r.d, added: r.added, removed: r.removed }));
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

// ── 访问计数 ──

export function incrementPageViews(): number {
  const d = getDB();
  const row = d
    .prepare("UPDATE page_views SET count = count + 1 WHERE id = 1 RETURNING count")
    .get() as { count: number };
  return row.count;
}

export function getPageViews(): number {
  const d = getDB();
  const row = d
    .prepare("SELECT count FROM page_views WHERE id = 1")
    .get() as { count: number } | undefined;
  return row?.count ?? 0;
}
