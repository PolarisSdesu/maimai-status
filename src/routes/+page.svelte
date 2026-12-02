<script lang="ts">
  import { browser } from "$app/env";
  import { replaceState } from "$app/navigation";
  import type {
    StatusData,
    ProvinceInfo,
    CalendarDay,
    Machine,
    ChangesByDateResponse,
  } from "$lib/types";
  import {
    formatTime,
    relativeTime,
    getTodayDateStr,
    getBeijingNowParts,
    getBeijingTodayStartISO,
  } from "$lib/utils";
  import { DEFAULT_PROVINCE } from "$lib/constants";
  import Header from "$lib/Header.svelte";
  import StatusCard from "$lib/StatusCard.svelte";
  import StatsGrid from "$lib/StatsGrid.svelte";
  import HistoryCalendar from "$lib/HistoryCalendar.svelte";
  import MachineList from "$lib/MachineList.svelte";
  import TodayChanges from "$lib/TodayChanges.svelte";
  import Footer from "$lib/Footer.svelte";
  import Modal from "$lib/Modal.svelte";
  import SearchOverlay from "$lib/SearchOverlay.svelte";
  import MachineDetail from "$lib/MachineDetail.svelte";
  import DateChangesList from "$lib/DateChangesList.svelte";

  let { data } = $props();

  const init = (() => $state.snapshot(data))();

  // ── 核心数据：全量机台 + 客户端过滤 ──
  let allMachines = $state<Machine[]>(init.allMachines);
  let selectedProvince = $state(init.province);
  let provinces = $state<ProvinceInfo[]>(init.provinces);

  let displayMachines = $derived(
    selectedProvince === "全国"
      ? allMachines
      : allMachines.filter((m) => m.province === selectedProvince),
  );
  let provinceCount = $derived(displayMachines.length);

  // 今日变更
  let todayChanges = $state<{ added: number; removed: number }>(
    init.todayChanges,
  );
  let recentChanges = $state<StatusData["recentChanges"]>(init.recentChanges);
  // 全国今日移除机台的省份分布，供客户端按省份过滤计算 removed
  let todayRemovedProvinces = $state<{ province: string }[]>(
    init.todayRemovedProvinces,
  );

  // ── UI 状态 ──
  let darkMode = $state(false);

  // 日历：始终显示全国数据
  let calYear = $state(init.calYear);
  let calMonth = $state(init.calMonth);
  let calDays = $state<CalendarDay[]>(init.calDays);
  let calLoading = $state(false);
  // 省份高亮：Set<dateStr> 表示该日期选中省份有变更
  let provinceHighlightDates = $state<Set<string>>(
    buildHighlightSet(init.provinceHighlightDates),
  );

  function buildHighlightSet(days: CalendarDay[]): Set<string> {
    return new Set(
      days.filter((d) => d.added > 0 || d.removed > 0).map((d) => d.date),
    );
  }

  // Search overlay
  let searchOpen = $state(false);

  // Modal（支持骨架屏加载）
  let modalOpen = $state(false);
  let modalLoading = $state(false);
  let modalTitle = $state("");
  let selectedMachine = $state<Machine | null>(null);
  let selectedDateChanges = $state<ChangesByDateResponse | null>(null);

  // ── 请求竞态控制器 ──
  let aggregatesCtrl: AbortController | null = null;
  let highlightsCtrl: AbortController | null = null;
  let calendarCtrl: AbortController | null = null;
  let dateChangesCtrl: AbortController | null = null;

  $effect(() => {
    if (!browser) return;
    const saved = localStorage.getItem("theme");
    if (
      saved === "dark" ||
      (!saved && window.matchMedia("(prefers-color-scheme: dark)").matches)
    ) {
      darkMode = true;
    }
    applyTheme(darkMode);
  });

  // 全局搜索快捷键：Cmd/Ctrl + K 或 /
  $effect(() => {
    if (!browser) return;
    function onKeydown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        searchOpen = !searchOpen;
        return;
      }
      if (e.key === "/" && !searchOpen && !modalOpen) {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
        e.preventDefault();
        searchOpen = true;
      }
    }
    window.addEventListener("keydown", onKeydown);
    return () => window.removeEventListener("keydown", onKeydown);
  });

  function toggleTheme() {
    darkMode = !darkMode;
    applyTheme(darkMode);
    localStorage.setItem("theme", darkMode ? "dark" : "light");
  }

  function applyTheme(dark: boolean) {
    document.documentElement.classList.toggle("dark", dark);
    document.documentElement.style.colorScheme = dark ? "dark" : "light";
  }

  // ── 客户端计算今日变更（统一北京时间口径）──
  function computeTodayChanges(machines: Machine[]): {
    added: number;
    removed: number;
  } {
    const todayISO = getBeijingTodayStartISO();

    const provMachines =
      selectedProvince === "全国"
        ? machines
        : machines.filter((m) => m.province === selectedProvince);

    const added = provMachines.filter(
      (m) => (m.is_active ?? 1) === 1 && m.first_seen_at >= todayISO,
    ).length;

    const removed =
      selectedProvince === "全国"
        ? todayRemovedProvinces.length
        : todayRemovedProvinces.filter((r) => r.province === selectedProvince)
            .length;

    return { added, removed };
  }

  // ── 省份切换：机台即时更新，仅后台刷新聚合数据 ──
  async function refreshAggregates() {
    aggregatesCtrl?.abort();
    const ctrl = new AbortController();
    aggregatesCtrl = ctrl;

    try {
      const resp = await fetch(
        `/api/aggregates?province=${encodeURIComponent(selectedProvince)}`,
        { signal: ctrl.signal },
      );
      if (resp.ok && !ctrl.signal.aborted) {
        const d = await resp.json();
        todayChanges = d.todayChanges;
        recentChanges = d.recentChanges;
      }
    } catch (err) {
      if ((err as Error)?.name !== "AbortError") {
        console.warn("[refreshAggregates] 刷新聚合数据失败:", err);
      }
    }
  }

  /** 仅获取省份日历高亮数据，日历主体不变 */
  async function fetchProvinceHighlights() {
    highlightsCtrl?.abort();
    if (selectedProvince === "全国") {
      highlightsCtrl = null;
      provinceHighlightDates = new Set();
      return;
    }

    const ctrl = new AbortController();
    highlightsCtrl = ctrl;

    try {
      const resp = await fetch(
        `/api/history-calendar?year=${calYear}&month=${calMonth}&province=${encodeURIComponent(selectedProvince)}`,
        { signal: ctrl.signal },
      );
      if (resp.ok && !ctrl.signal.aborted) {
        const days: CalendarDay[] = await resp.json();
        provinceHighlightDates = buildHighlightSet(days);
      }
    } catch (err) {
      if ((err as Error)?.name !== "AbortError") {
        console.warn("[fetchProvinceHighlights] 获取省份日历高亮失败:", err);
      }
    }
  }

  /** 日历导航：刷新全国数据 + 省份高亮 */
  async function fetchCalendar() {
    calendarCtrl?.abort();
    const ctrl = new AbortController();
    calendarCtrl = ctrl;

    calLoading = true;
    try {
      const [natResp] = await Promise.all([
        fetch(
          `/api/history-calendar?year=${calYear}&month=${calMonth}&province=${encodeURIComponent("全国")}`,
          { signal: ctrl.signal },
        ),
        fetchProvinceHighlights(),
      ]);
      if (natResp.ok && !ctrl.signal.aborted) {
        calDays = (await natResp.json()) as CalendarDay[];
      }
    } catch (err) {
      if ((err as Error)?.name !== "AbortError") {
        console.warn("[fetchCalendar] 获取日历失败:", err);
      }
    } finally {
      if (!ctrl.signal.aborted) {
        calLoading = false;
      }
    }
  }

  function syncProvinceUrl(province: string) {
    if (!browser) return;
    const url = new URL(window.location.href);
    if (province === DEFAULT_PROVINCE) {
      url.searchParams.delete("province");
    } else {
      url.searchParams.set("province", province);
    }
    replaceState(url, {});
  }

  function onProvinceChange(e: Event) {
    const sel = e.target as HTMLSelectElement;
    selectedProvince = sel.value;
    sel.blur();
    syncProvinceUrl(selectedProvince);
    // 即时: 今日变更近似值 + 省份高亮
    todayChanges = computeTodayChanges(allMachines);
    fetchProvinceHighlights();
    // 后台: 精确聚合数据
    refreshAggregates();
  }

  // ── 日历导航（北京时间口径）──
  function prevMonth() {
    if (calMonth === 1) {
      calMonth = 12;
      calYear--;
    } else {
      calMonth--;
    }
    fetchCalendar();
  }

  function nextMonth() {
    const now = getBeijingNowParts();
    if (calYear === now.year && calMonth >= now.month) return;
    if (calMonth === 12) {
      calMonth = 1;
      calYear++;
    } else {
      calMonth++;
    }
    fetchCalendar();
  }

  function canGoNext(): boolean {
    const now = getBeijingNowParts();
    return !(calYear === now.year && calMonth >= now.month);
  }

  function openMachineDetail(machine: Machine) {
    dateChangesCtrl?.abort();
    selectedMachine = machine;
    selectedDateChanges = null;
    modalTitle = machine.arcade_name;
    modalLoading = false;
    modalOpen = true;
  }

  /** 点击日期 / 今日变更 → 先弹窗 + 骨架屏，再加载数据 */
  async function openDateChanges(dateStr: string) {
    dateChangesCtrl?.abort();
    const ctrl = new AbortController();
    dateChangesCtrl = ctrl;

    modalTitle = `${dateStr} 变更`;
    selectedMachine = null;
    selectedDateChanges = null;
    modalLoading = true;
    modalOpen = true;

    try {
      const resp = await fetch(
        `/api/changes-by-date?date=${dateStr}&province=${encodeURIComponent(selectedProvince)}`,
        { signal: ctrl.signal },
      );
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      if (!ctrl.signal.aborted) {
        selectedDateChanges = (await resp.json()) as ChangesByDateResponse;
        modalLoading = false;
      }
    } catch (err) {
      if ((err as Error)?.name !== "AbortError") {
        console.warn("[openDateChanges] 获取日期变更失败:", err);
        modalLoading = false;
      }
    }
  }

  const footerFormattedTime = formatTime(init.lastUpdated);
  const footerRelativeTime = relativeTime(init.lastUpdated);

  const statusInfo = $derived({
    ok: displayMachines.length > 0,
    province: selectedProvince,
    totalCount: allMachines.length,
    provinceCount,
  });

  function closeModal() {
    dateChangesCtrl?.abort();
    modalOpen = false;
    selectedMachine = null;
    selectedDateChanges = null;
    modalLoading = false;
  }
</script>

<svelte:head>
  <title>全国舞萌机台数据库</title>
</svelte:head>

<Header
  {selectedProvince}
  {provinces}
  totalCount={allMachines.length}
  {darkMode}
  {onProvinceChange}
  onToggleTheme={toggleTheme}
  onSearchClick={() => {
    searchOpen = true;
  }}
/>

<main class="page-body">
  <StatusCard
    status="loaded"
    data={statusInfo as StatusData}
    errorMsg=""
    onRetry={() => {}}
  />

  <StatsGrid
    {provinceCount}
    totalCount={allMachines.length}
    added={todayChanges.added}
    removed={todayChanges.removed}
    province={selectedProvince}
  />

  <HistoryCalendar
    {calYear}
    {calMonth}
    {calDays}
    {calLoading}
    canGoNext={canGoNext()}
    highlightDates={selectedProvince !== "全国"
      ? provinceHighlightDates
      : undefined}
    onPrevMonth={prevMonth}
    onNextMonth={nextMonth}
    onDateClick={openDateChanges}
  />

  <TodayChanges
    {todayChanges}
    {recentChanges}
    onClick={() => {
      openDateChanges(getTodayDateStr());
    }}
  />

  <MachineList
    machines={displayMachines}
    province={selectedProvince}
    showProvince={selectedProvince === "全国"}
    onMachineClick={openMachineDetail}
  />

  <Footer
    lastUpdated={init.lastUpdated}
    formattedTime={footerFormattedTime}
    relativeTimeStr={footerRelativeTime}
  />
</main>

<Modal open={modalOpen} title={modalTitle} onclose={closeModal}>
  {#if modalLoading}
    <div class="modal-skeleton">
      <div class="skel skel-line"></div>
      <div class="skel skel-line"></div>
      <div class="skel skel-line"></div>
    </div>
  {:else if selectedMachine}
    <MachineDetail
      machine={selectedMachine}
      fallbackLastUpdated={init.lastUpdated}
    />
  {:else if selectedDateChanges}
    <DateChangesList
      data={selectedDateChanges}
      province={selectedProvince}
      onMachineClick={openMachineDetail}
    />
  {/if}
</Modal>

<SearchOverlay
  open={searchOpen}
  onclose={() => {
    searchOpen = false;
  }}
  onMachineClick={openMachineDetail}
  {allMachines}
/>

<style>
  .page-body {
    min-width: 0;
  }

  .modal-skeleton {
    padding: 8px 0;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
</style>
