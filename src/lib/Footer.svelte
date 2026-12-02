<script lang="ts">
  import { browser } from "$app/env";
  import { relativeTime } from "./utils";

  interface Props {
    lastUpdated: string;
    formattedTime: string;
    relativeTimeStr: string;
  }

  let { lastUpdated, formattedTime, relativeTimeStr }: Props = $props();

  let viewCount = $state(0);
  let liveRelative = $state<string | null>(null);
  const displayRelative = $derived(liveRelative ?? relativeTimeStr);

  $effect(() => {
    if (!browser) return;

    // 刷新相对时间（避免 SSR 缓存页显示过期文案），并每分钟更新一次
    liveRelative = relativeTime(lastUpdated);
    const timer = setInterval(() => {
      liveRelative = relativeTime(lastUpdated);
    }, 60_000);

    return () => clearInterval(timer);
  });

  $effect(() => {
    if (!browser) return;
    const visited = sessionStorage.getItem("maimai_visited");
    if (visited) {
      // 同一会话不重复计数，只读取
      fetch("/api/page-view")
        .then((r) => r.json())
        .then((d) => {
          viewCount = d.count;
        })
        .catch(() => {});
    } else {
      sessionStorage.setItem("maimai_visited", "1");
      fetch("/api/page-view", { method: "POST" })
        .then((r) => r.json())
        .then((d) => {
          viewCount = d.count;
        })
        .catch(() => {});
    }
  });
</script>

<div class="footer">
  <div>全国舞萌机台数据库</div>
  <span>上次同步：{formattedTime} ({displayRelative})</span><span
    class="footer-sep">・</span
  ><span>每 10 分钟自动更新</span>
  {#if viewCount > 0}
    <div>网站访问总次数：{viewCount.toLocaleString()}</div>
  {/if}
  <div class="powered">Data by SEGA 官方机台注册 API</div>
  <div class="social-links">
    <a href="https://x.com/iamgbxin" target="_blank" rel="noopener noreferrer"
      >X (旧 Twitter)</a
    >
    <span class="social-sep">|</span>
    <a
      href="https://space.bilibili.com/294080110/lists"
      target="_blank"
      rel="noopener noreferrer">bilibili</a
    >
    <span class="social-sep">|</span>
    <a
      href="https://github.com/PolarisSdesu/maimai-status"
      target="_blank"
      rel="noopener noreferrer">GitHub</a
    >
  </div>
</div>

<style>
  .footer {
    text-align: center;
    margin-top: 32px;
    padding: 16px 0;
    font-size: 12px;
    color: hsl(var(--muted-foreground));
  }
  .footer-sep {
    opacity: 0.5;
    margin: 0 2px;
  }
  .footer .powered {
    margin-top: 8px;
    font-size: 11px;
    opacity: 0.6;
  }
  .social-links {
    margin-top: 8px;
    font-size: 12px;
  }
  .social-links a {
    color: hsl(var(--muted-foreground));
    text-decoration: none;
    transition: color 0.15s;
  }
  .social-links a:active {
    color: hsl(var(--foreground));
  }
  @media (any-hover: hover) {
    .social-links a:hover {
      color: hsl(var(--foreground));
    }
  }
  .social-sep {
    opacity: 0.4;
    margin: 0 4px;
  }
</style>
