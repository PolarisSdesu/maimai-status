import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import type { Location, LocationRecord, ProvinceInfo } from "./types";

type DB = ReturnType<typeof Database>;

const DB_PATH = "data/maimai.db";

/** 北京时间相对 UTC 的固定偏移（中国不使用夏令时） */
const CN_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** 北京时间某一天的起点，转成可与库内 ISO 时间直接比较的 UTC 字符串 */
function cnDayStartISO(now = new Date()): string {
  const shifted = now.getTime() + CN_OFFSET_MS;
  return new Date(Math.floor(shifted / DAY_MS) * DAY_MS - CN_OFFSET_MS).toISOString();
}

/** 北京时间 YYYY-MM-DD 当天 [00:00, 次日 00:00) 的 UTC 区间 */
function cnDayRangeISO(dateStr: string): [string, string] {
  const start = Date.parse(`${dateStr}T00:00:00+08:00`);
  if (Number.isNaN(start)) return ["", ""];
  return [new Date(start).toISOString(), new Date(start + DAY_MS).toISOString()];
}

/** 北京时间某月 [1 日 00:00, 次月 1 日 00:00) 的 UTC 区间 */
function cnMonthRangeISO(year: number, month: number): [string, string] {
  const start = Date.UTC(year, month - 1, 1) - CN_OFFSET_MS;
  const end = Date.UTC(year, month, 1) - CN_OFFSET_MS;
  return [new Date(start).toISOString(), new Date(end).toISOString()];
}

let db: DB;

export function initDB(): DB {
  mkdirSync("data", { recursive: true });

  db = new Database(DB_PATH);
  db.pragma("journal_mode = WAL");
  // 轮询每次只提交一次事务，NORMAL 已足够安全，且省掉每次 commit 的 fsync
  db.pragma("synchronous = NORMAL");
  db.pragma("busy_timeout = 5000");
  db.pragma("cache_size = -16000"); // 16 MB，数据库实际只有 ~2 MB
  db.pragma("mmap_size = 268435456"); // 256 MB mmap
  db.pragma("temp_store = MEMORY");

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
  // 历史上建了 7 个索引，其中 3 个从未被查询命中，反而拖慢每次轮询的全表 upsert。
  // 保留 4 个真正有用的：
  //   active_prov_name       → 全国/按省列表（同时消除 ORDER BY 的临时排序）
  //   active_prov_firstseen  → 今日新增、按省时间范围
  //   first_seen             → 日历 / 某日变更的范围扫描
  //   removed_at             → 今日移除 / 日历移除
  db.exec(`DROP INDEX IF EXISTS idx_locations_province_active`);
  db.exec(`DROP INDEX IF EXISTS idx_locations_last_seen`);
  db.exec(`DROP INDEX IF EXISTS idx_locations_arcade_name`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_locations_first_seen ON locations(first_seen_at)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_locations_removed_at ON locations(removed_at)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_locations_active_prov_firstseen ON locations(is_active, province, first_seen_at)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_locations_active_prov_name ON locations(is_active, province, arcade_name)`);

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

  // 一次全表扫描同时拿到活跃 id 和 id → first_seen_at，避免每轮轮询扫两遍
  const existingRows = d
    .prepare("SELECT id, first_seen_at, is_active FROM locations")
    .all() as { id: string; first_seen_at: string; is_active: number }[];

  const existingMap = new Map(existingRows.map((r) => [r.id, r.first_seen_at]));
  const activeIds = new Set(existingRows.filter((r) => r.is_active === 1).map((r) => r.id));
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

/** 对外返回的机台字段：不要用 SELECT *，否则会把 removed_at 等内部字段也序列化给浏览器 */
const LOCATION_COLUMNS =
  "id, province, arcade_name, address, place_id, first_seen_at, last_seen_at, is_active";

/** 最近一次成功轮询的时间（所有在线机台的 last_seen_at 会在同一事务里更新） */
export function getLastSyncAt(): string {
  const d = getDB();
  const row = d
    .prepare("SELECT MAX(last_seen_at) as t FROM locations")
    .get() as { t: string | null } | undefined;
  return row?.t ?? new Date(0).toISOString();
}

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
      .prepare(
        `SELECT ${LOCATION_COLUMNS} FROM locations WHERE is_active = 1 ORDER BY province, arcade_name`,
      )
      .all() as LocationRecord[];
  }
  return d
    .prepare(
      `SELECT ${LOCATION_COLUMNS} FROM locations WHERE is_active = 1 AND province = ? ORDER BY arcade_name`,
    )
    .all(province) as LocationRecord[];
}

/** 今日变更：新增和移除均只看今天（使用 removed_at 永久记录）。
 *  两个子查询各自命中索引，避免全表 SUM(CASE) 扫描。 */
export function getTodayChangesByProvince(province: string): { added: number; removed: number } {
  const d = getDB();
  const todayISO = cnDayStartISO();
  const provFilter = province === "全国" ? "" : " AND province = ?";
  const params = province === "全国" ? [] : [province];

  const row = d
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM locations
           WHERE is_active = 1 AND first_seen_at >= ?${provFilter}) AS added,
         (SELECT COUNT(*) FROM locations
           WHERE removed_at >= ?${provFilter}) AS removed`,
    )
    .get(todayISO, ...params, todayISO, ...params) as { added: number; removed: number };

  return { added: row.added, removed: row.removed };
}

export function getActiveLocations(): LocationRecord[] {
  return getActiveLocationsByProvince("全国");
}

/** 今天新增的机台（北京时间今天） */
export function getTodayNewLocations(): LocationRecord[] {
  const d = getDB();
  return d
    .prepare(
      "SELECT * FROM locations WHERE is_active = 1 AND first_seen_at >= ? ORDER BY first_seen_at DESC",
    )
    .all(cnDayStartISO()) as LocationRecord[];
}

/** 近期变更的机台名称（新增和移除均只看今天，使用 removed_at 永久记录） */
export function getTodayChangedMachines(province: string): {
  added: { province: string; arcade_name: string }[];
  removed: { province: string; arcade_name: string }[];
} {
  const d = getDB();
  const todayISO = cnDayStartISO();

  const provFilter = province === "全国" ? "" : " AND province = ?";
  const params = province === "全国" ? [] : [province];

  const added = d
    .prepare(
      `SELECT province, arcade_name FROM locations WHERE is_active = 1 AND first_seen_at >= ?${provFilter} ORDER BY first_seen_at DESC LIMIT 20`,
    )
    .all(todayISO, ...params) as { province: string; arcade_name: string }[];

  const removed = d
    .prepare(
      `SELECT province, arcade_name FROM locations WHERE removed_at >= ?${provFilter} ORDER BY removed_at DESC LIMIT 20`,
    )
    .all(todayISO, ...params) as { province: string; arcade_name: string }[];

  return { added, removed };
}

/** 今日移除机台（全国，不限量），供前端按省份过滤计算 removed 计数 */
export function getTodayRemovedProvinces(): { province: string }[] {
  const d = getDB();
  return d
    .prepare("SELECT province FROM locations WHERE removed_at >= ?")
    .all(cnDayStartISO()) as { province: string }[];
}

export function getTotalLocationCount(): number {
  const d = getDB();
  const row = d.prepare("SELECT COUNT(*) as count FROM locations WHERE is_active = 1").get() as
    | { count: number }
    | undefined;
  return row?.count ?? 0;
}

/** 日历热力图：某月每天的新增/移除数（从 locations 表按省份过滤）。
 *  按北京时间分日，并用半开时间区间命中 first_seen / removed_at 索引；
 *  移除使用 removed_at（永久记录），不依赖 is_active。 */
export function getCalendarByProvince(
  year: number,
  month: number,
  province: string,
): { date: string; added: number; removed: number }[] {
  const d = getDB();
  const [start, end] = cnMonthRangeISO(year, month);

  const provFilter = province === "全国" ? "" : " AND province = ?";
  const provParams = province === "全国" ? [] : [province];

  const rows = d
    .prepare(
      `SELECT d, COALESCE(SUM(a), 0) as added, COALESCE(SUM(r), 0) as removed FROM (
         SELECT date(first_seen_at, '+8 hours') as d, 1 as a, 0 as r
         FROM locations
         WHERE first_seen_at >= ? AND first_seen_at < ?${provFilter}
         UNION ALL
         SELECT date(removed_at, '+8 hours') as d, 0 as a, 1 as r
         FROM locations
         WHERE removed_at IS NOT NULL AND removed_at >= ? AND removed_at < ?${provFilter}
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

/** 获取指定日期（北京时间）某省份的机台变更列表（含完整记录）。
 *  使用范围条件而不是 DATE(column)=?，可以命中 first_seen / removed_at 索引。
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
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return { added: [], removed: [], isInit: false };
  }

  const [start, end] = cnDayRangeISO(dateStr);
  const provFilter = province === "全国" ? "" : " AND province = ?";
  const params = province === "全国" ? [] : [province];

  const earliest = d
    .prepare("SELECT date(MIN(first_seen_at), '+8 hours') as d FROM locations")
    .get() as { d: string } | undefined;
  const isInit = earliest?.d === dateStr;

  const added = d
    .prepare(
      `SELECT * FROM locations WHERE first_seen_at >= ? AND first_seen_at < ?${provFilter} ORDER BY arcade_name LIMIT 200`,
    )
    .all(start, end, ...params) as LocationRecord[];

  const removed = d
    .prepare(
      `SELECT * FROM locations WHERE removed_at >= ? AND removed_at < ?${provFilter} ORDER BY arcade_name LIMIT 200`,
    )
    .all(start, end, ...params) as LocationRecord[];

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
