import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { CompactLocationRecord, Location, LocationRecord, ProvinceInfo } from "./types";

type DB = ReturnType<typeof Database>;

const DB_PATH = process.env.DB_PATH || "data/maimai.db";

/** 北京时间相对 UTC 的固定偏移（中国不使用夏令时） */
const CN_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** 当前北京时间的年、月、日与 YYYY-MM-DD 字符串 */
export function cnNowParts(now = new Date()): {
  year: number;
  month: number;
  day: number;
  dateStr: string;
} {
  const shifted = new Date(now.getTime() + CN_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const dateStr = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return { year, month, day, dateStr };
}

/** 北京时间某一天的起点，转成可与库内 ISO 时间直接比较的 UTC 字符串 */
export function cnDayStartISO(now = new Date()): string {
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

let db: DB | null = null;

// ── 进程内只读缓存（随数据变更或北京时间跨日自动失效） ──
let dataVersion = 0;
let cacheEpoch = "";
const readCache = new Map<string, unknown>();

function cached<T>(key: string, compute: () => T): T {
  const epoch = `${dataVersion}:${cnNowParts().dateStr}`;
  if (epoch !== cacheEpoch) {
    readCache.clear();
    cacheEpoch = epoch;
  }
  if (readCache.has(key)) {
    return readCache.get(key) as T;
  }
  const value = compute();
  readCache.set(key, value);
  return value;
}

export function invalidateReadCache(): void {
  dataVersion++;
  readCache.clear();
}

export function initDB(): DB {
  if (db) return db;

  mkdirSync(dirname(DB_PATH), { recursive: true });

  const instance = new Database(DB_PATH);
  instance.pragma("journal_mode = WAL");
  // 轮询每次只提交一次事务，NORMAL 已足够安全，且省掉每次 commit 的 fsync
  instance.pragma("synchronous = NORMAL");
  instance.pragma("busy_timeout = 5000");
  instance.pragma("cache_size = -16000"); // 16 MB，数据库实际只有 ~2 MB
  instance.pragma("mmap_size = 268435456"); // 256 MB mmap
  instance.pragma("temp_store = MEMORY");

  instance.exec(`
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

  instance.exec(`
    CREATE TABLE IF NOT EXISTS page_views (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      count INTEGER DEFAULT 0
    )
  `);
  instance.exec(`INSERT OR IGNORE INTO page_views (id, count) VALUES (1, 0)`);

  // ── 元数据表：记录 last_sync_at，避免每次轮询重写全部未变更机台行 ──
  instance.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);

  // ── 迁移：添加 removed_at 列（永久记录移除时间，不因机台重新上线而清除）──
  const hasRemovedAt = instance.prepare("PRAGMA table_info(locations)").all() as { name: string }[];
  if (!hasRemovedAt.some((c) => c.name === "removed_at")) {
    instance.exec(`ALTER TABLE locations ADD COLUMN removed_at TEXT`);
    // 回填已有数据：is_active=0 的行用 last_seen_at 作为 removed_at
    instance.exec(
      `UPDATE locations SET removed_at = last_seen_at WHERE is_active = 0 AND removed_at IS NULL`,
    );
  }

  // ── 索引 ──
  instance.exec(`DROP INDEX IF EXISTS idx_locations_province_active`);
  instance.exec(`DROP INDEX IF EXISTS idx_locations_last_seen`);
  instance.exec(`DROP INDEX IF EXISTS idx_locations_arcade_name`);
  instance.exec(`CREATE INDEX IF NOT EXISTS idx_locations_first_seen ON locations(first_seen_at)`);
  instance.exec(`CREATE INDEX IF NOT EXISTS idx_locations_removed_at ON locations(removed_at)`);
  instance.exec(
    `CREATE INDEX IF NOT EXISTS idx_locations_active_prov_firstseen ON locations(is_active, province, first_seen_at)`,
  );
  instance.exec(
    `CREATE INDEX IF NOT EXISTS idx_locations_active_prov_name ON locations(is_active, province, arcade_name)`,
  );

  db = instance;
  invalidateReadCache();
  return db;
}

export function getDB(): DB {
  if (!db) return initDB();
  return db;
}

export function closeDB(): void {
  if (db) {
    try {
      db.close();
    } catch (err) {
      console.error("[db] 关闭数据库失败:", err instanceof Error ? err.message : err);
    }
    db = null;
  }
}

/** 用 SEGA API 数据更新本地库，返回本次变更数与实际写盘数 */
export function updateLocations(
  data: Location[],
): { added: number; removed: number; updated: number } {
  const d = getDB();
  const now = new Date().toISOString();

  if (data.length === 0) {
    throw new Error("上游返回空列表，已拒绝写入以保护现有数据");
  }

  // 一次全表扫描拿到现有字段，避免无变更时整表重写
  const existingRows = d
    .prepare(
      "SELECT id, province, arcade_name, address, place_id, first_seen_at, is_active FROM locations",
    )
    .all() as {
    id: string;
    province: string;
    arcade_name: string;
    address: string;
    place_id: string;
    first_seen_at: string;
    is_active: number;
  }[];

  const existingMap = new Map(existingRows.map((r) => [r.id, r]));
  let activeCount = 0;
  for (const r of existingRows) {
    if (r.is_active === 1) activeCount++;
  }

  // 异常熔断：若库内已有数据，单次拉取数量骤降超过 50% 视为上游接口异常，拒绝清空
  if (activeCount >= 100 && data.length < activeCount * 0.5) {
    throw new Error(
      `上游数据异常骤降（当前活跃 ${activeCount} 台，本次仅 ${data.length} 台），已拒绝写入`,
    );
  }

  const incomingIds = new Set(data.map((loc) => loc.id));
  const isInit = activeCount === 0;
  const toDeactivate = isInit
    ? []
    : existingRows.filter((r) => r.is_active === 1 && !incomingIds.has(r.id)).map((r) => r.id);

  const deactivateStmt = d.prepare(
    "UPDATE locations SET is_active = 0, last_seen_at = ?, removed_at = COALESCE(removed_at, ?) WHERE id = ?",
  );
  const insertStmt = d.prepare(`
    INSERT INTO locations (id, province, arcade_name, address, place_id, first_seen_at, last_seen_at, is_active)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1)
  `);
  const updateStmt = d.prepare(`
    UPDATE locations
    SET province = ?, arcade_name = ?, address = ?, place_id = ?, last_seen_at = ?, is_active = 1
    WHERE id = ?
  `);
  const setSyncStmt = d.prepare(
    `INSERT INTO meta (key, value) VALUES ('last_sync_at', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  );

  let added = 0;
  let updated = 0;

  const syncAll = d.transaction(() => {
    for (const id of toDeactivate) {
      deactivateStmt.run(now, now, id);
    }

    for (const loc of data) {
      const existing = existingMap.get(loc.id);
      if (!existing) {
        if (!isInit) added++;
        insertStmt.run(
          loc.id,
          loc.province,
          loc.arcadeName,
          loc.address,
          loc.placeId ?? "",
          now,
          now,
        );
      } else {
        const placeId = loc.placeId ?? "";
        const changed =
          existing.is_active !== 1 ||
          existing.province !== loc.province ||
          existing.arcade_name !== loc.arcadeName ||
          existing.address !== loc.address ||
          (existing.place_id ?? "") !== placeId;

        if (changed) {
          updated++;
          updateStmt.run(loc.province, loc.arcadeName, loc.address, placeId, now, loc.id);
        }
      }
    }

    setSyncStmt.run(now);
  });

  syncAll();
  invalidateReadCache();

  return { added, removed: toDeactivate.length, updated };
}

// ── Province-aware queries ──

/** 对外返回的机台完整字段（不暴露 removed_at 等内部字段） */
const LOCATION_COLUMNS =
  "id, province, arcade_name, address, place_id, first_seen_at, last_seen_at, is_active";

/** 首屏 SSR 精简字段（去掉所有在线行重复的 is_active/last_seen_at 及列表未使用的 place_id） */
const COMPACT_LOCATION_COLUMNS = "id, province, arcade_name, address, first_seen_at";

/** 最近一次成功轮询的时间 */
export function getLastSyncAt(): string {
  return cached("lastSyncAt", () => {
    const d = getDB();
    const metaRow = d
      .prepare("SELECT value FROM meta WHERE key = 'last_sync_at'")
      .get() as { value: string } | undefined;
    if (metaRow?.value) return metaRow.value;

    const row = d
      .prepare("SELECT MAX(last_seen_at) as t FROM locations")
      .get() as { t: string | null } | undefined;
    return row?.t ?? new Date(0).toISOString();
  });
}

/** 所有有活跃机台的省份及其数量，按数量降序 */
export function getAllProvinces(): ProvinceInfo[] {
  return cached("provinces", () => {
    const d = getDB();
    return d
      .prepare(
        "SELECT province, COUNT(*) as count FROM locations WHERE is_active = 1 GROUP BY province ORDER BY count DESC",
      )
      .all() as ProvinceInfo[];
  });
}

/** 首屏 SSR 用：全国活跃机台精简字段 */
export function getCompactActiveLocations(): CompactLocationRecord[] {
  return cached("compactActiveLocations", () => {
    const d = getDB();
    return d
      .prepare(
        `SELECT ${COMPACT_LOCATION_COLUMNS} FROM locations WHERE is_active = 1 ORDER BY province, arcade_name`,
      )
      .all() as CompactLocationRecord[];
  });
}

/** 按省份获取活跃机台，"全国" 返回全部 */
export function getActiveLocationsByProvince(province: string): LocationRecord[] {
  return cached(`active:${province}`, () => {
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
  });
}

/** 今日变更：新增和移除均只看今天（使用 removed_at 永久记录）。
 *  两个子查询各自命中索引，避免全表 SUM(CASE) 扫描。 */
export function getTodayChangesByProvince(province: string): { added: number; removed: number } {
  return cached(`todayChanges:${province}`, () => {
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
  });
}

/** 近期变更的机台名称（新增和移除均只看今天，使用 removed_at 永久记录） */
export function getTodayChangedMachines(province: string): {
  added: { province: string; arcade_name: string }[];
  removed: { province: string; arcade_name: string }[];
} {
  return cached(`todayChangedMachines:${province}`, () => {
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
  });
}

/** 今日移除机台（全国，不限量），供前端按省份过滤计算 removed 计数 */
export function getTodayRemovedProvinces(): { province: string }[] {
  return cached("todayRemovedProvinces", () => {
    const d = getDB();
    return d
      .prepare("SELECT province FROM locations WHERE removed_at >= ?")
      .all(cnDayStartISO()) as { province: string }[];
  });
}

export function getTotalLocationCount(): number {
  return cached("totalLocationCount", () => {
    const d = getDB();
    const row = d
      .prepare("SELECT COUNT(*) as count FROM locations WHERE is_active = 1")
      .get() as { count: number } | undefined;
    return row?.count ?? 0;
  });
}

/** 日历热力图：某月每天的新增/移除数（从 locations 表按省份过滤）。
 *  按北京时间分日，并用半开时间区间命中 first_seen / removed_at 索引；
 *  移除使用 removed_at（永久记录），不依赖 is_active。 */
export function getCalendarByProvince(
  year: number,
  month: number,
  province: string,
): { date: string; added: number; removed: number }[] {
  return cached(`cal:${year}-${month}:${province}`, () => {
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
        start,
        end,
        ...provParams,
        start,
        end,
        ...provParams,
      ) as { d: string; added: number; removed: number }[];

    return rows.map((r) => ({ date: r.d, added: r.added, removed: r.removed }));
  });
}

/** 搜索机台：按名称、地址、省份模糊匹配，全国范围 */
export function searchLocations(query: string): LocationRecord[] {
  const d = getDB();
  const pattern = `%${query}%`;
  return d
    .prepare(
      `SELECT ${LOCATION_COLUMNS} FROM locations WHERE is_active = 1 AND (arcade_name LIKE ? OR address LIKE ? OR province LIKE ?) ORDER BY province, arcade_name LIMIT 100`,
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
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return { added: [], removed: [], isInit: false };
  }

  return cached(`changesByDate:${dateStr}:${province}`, () => {
    const d = getDB();
    const [start, end] = cnDayRangeISO(dateStr);
    if (!start || !end) return { added: [], removed: [], isInit: false };

    const provFilter = province === "全国" ? "" : " AND province = ?";
    const params = province === "全国" ? [] : [province];

    const earliest = d
      .prepare("SELECT date(MIN(first_seen_at), '+8 hours') as d FROM locations")
      .get() as { d: string } | undefined;
    const isInit = earliest?.d === dateStr;

    const added = d
      .prepare(
        `SELECT ${LOCATION_COLUMNS} FROM locations WHERE first_seen_at >= ? AND first_seen_at < ?${provFilter} ORDER BY arcade_name LIMIT 200`,
      )
      .all(start, end, ...params) as LocationRecord[];

    const removed = d
      .prepare(
        `SELECT ${LOCATION_COLUMNS} FROM locations WHERE removed_at >= ? AND removed_at < ?${provFilter} ORDER BY arcade_name LIMIT 200`,
      )
      .all(start, end, ...params) as LocationRecord[];

    return { added, removed, isInit };
  });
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
