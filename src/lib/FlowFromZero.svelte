<script lang="ts">
  import { browser } from '$app/env';
  import NumberFlow from '@number-flow/svelte';

  /**
   * 包装 NumberFlow：
   * - SSR 直接输出目标值（利于首屏可见与 SEO）
   * - 客户端首次挂载时从 0 流动到目标值，后续 value 变化自然过渡
   */
  interface Props {
    value: number;
    prefix?: string;
  }

  let { value, prefix = '' }: Props = $props();

  let display = $state(0);
  let ready = $state(false);
  const renderedValue = $derived(browser ? display : value);

  $effect(() => {
    if (!browser) return;

    if (!ready) {
      const id = requestAnimationFrame(() => {
        display = value;
        ready = true;
      });
      return () => cancelAnimationFrame(id);
    }

    display = value;
  });
</script>

<NumberFlow value={renderedValue} {prefix} respectMotionPreference={false} />
