declare module '*.svelte' {
  import type { Component } from 'svelte';
  const component: Component<Record<string, unknown>, Record<string, unknown>, string>;
  export default component;
}

declare module '*.css' {
  const empty: Record<string, never>;
  export default empty;
}

declare const __SPECOVO_INCLUDE_DEMO__: boolean | undefined;
