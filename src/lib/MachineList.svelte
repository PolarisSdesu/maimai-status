<script lang="ts">
  import type { Machine } from "./types";
  import { getBeijingTodayStartISO } from "./utils";
  import VirtualList from "./VirtualList.svelte";

  interface Props {
    machines: Machine[];
    province: string;
    showProvince?: boolean;
    onMachineClick?: (machine: Machine) => void;
  }

  let {
    machines,
    province,
    showProvince = false,
    onMachineClick,
  }: Props = $props();

  const todayStartISO = $derived.by(() => {
    void machines;
    return getBeijingTodayStartISO();
  });

  function handleClick(m: Machine) {
    onMachineClick?.(m);
  }
</script>

<div class="cal-card">
  <div class="cal-header">
    <div class="cal-title">
      {province === "全国" ? "全国" : province}机台总览
    </div>
    {#if machines.length > 0}
      <div class="cal-nav">
        <span class="badge">{machines.length} 台</span>
      </div>
    {/if}
  </div>
  <div class="cal-body cal-body-list">
    {#if machines.length > 0}
      <div class="virtual-list-wrapper">
        <VirtualList
          items={machines}
          itemHeight={56}
          key={(m) => m.id}
          overscan={8}
        >
          {#snippet child(m: Machine, _idx: number)}
            {@const isNew = m.first_seen_at >= todayStartISO}
            <div
              class="component-item"
              onclick={() => handleClick(m)}
              role="button"
              tabindex="0"
              onkeydown={(e: KeyboardEvent) => {
                if (e.key === "Enter") handleClick(m);
              }}
            >
              <div
                class="dot"
                class:new={isNew}
                class:online={!isNew}
              ></div>
              <div class="component-info">
                <div class="component-name">{m.arcade_name}</div>
                <div class="component-meta">
                  {showProvince ? `${m.province} · ${m.address}` : m.address}
                </div>
              </div>
              {#if isNew}
                <span class="component-tag tag-new">今日新增</span>
              {/if}
            </div>
          {/snippet}
        </VirtualList>
      </div>
    {:else}
      <div class="empty-state">暂无机台数据</div>
    {/if}
  </div>
</div>

<style>
  .virtual-list-wrapper {
    height: 70vh;
  }
</style>
