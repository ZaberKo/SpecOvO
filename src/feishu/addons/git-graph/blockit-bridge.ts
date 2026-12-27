import {
  BlockitClient,
  type BlockSnapshot,
  type DocMiniApp,
  type DocumentRef,
  type TextBlockData,
} from '@lark-opdev/block-docs-addon-api';
import { DEMO_GIT_GRAPH_SNAPSHOT } from './mock-fixtures.js';
import {
  extractSnapshotFromBlockText,
  GIT_GRAPH_DATA_MARKER,
  isSafeExternalUrl,
  parseGitGraphSnapshot,
  type GitGraphSnapshot,
  type UiLocale,
} from './types.js';

export type HostBridgeMode = 'html5-block' | 'feishu' | 'standalone';

export interface BridgeCallbacks {
  onSnapshot: (snapshot: GitGraphSnapshot, source: 'initial' | 'live') => void;
  onWaiting?: (reason: 'syncing' | 'timeout') => void;
  onDarkMode: (isDark: boolean) => void;
  onLocale: (locale: UiLocale) => void;
  getUiState?: () => {
    drawerOpen: boolean;
    expandedCapsules: string[];
  };
}

export interface HostBridge {
  readonly mode: HostBridgeMode;
  updateHeight: (heightPx: number) => void;
  toggleFullscreen: (enter: boolean) => Promise<boolean>;
  openExternalUrl: (url: string) => Promise<boolean>;
  destroy: () => void;
}

export interface StandaloneHostApi {
  pushSnapshot: (snapshot: unknown) => boolean;
  setDarkMode: (isDark: boolean) => void;
  setLocale: (locale: UiLocale) => void;
  getState: () => {
    mode: HostBridgeMode;
    contentHash: string | null;
    drawerOpen: boolean;
    expandedCapsules: string[];
  };
}

declare global {
  interface Window {
    __SPECOVO_GIT_GRAPH_HOST__?: StandaloneHostApi;
    __SPECOVO_INITIAL_SNAPSHOT__?: unknown;
  }
}

export const INLINE_SNAPSHOT_SCRIPT_ID = 'specovo-git-graph-data';
const FEISHU_HANDSHAKE_TIMEOUT_MS = 8000;
const DOC_CHANGE_DEBOUNCE_MS = 120;

function hasFeishuBlockitDescriptor(): boolean {
  try {
    const raw = window.name;
    if (!raw || !raw.trim().startsWith('{')) return false;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const hasBlockType =
      typeof parsed.blockTypeId === 'string' || typeof parsed.blockTypeID === 'string';
    const hasChannel = typeof parsed.channel === 'string' && parsed.channel.length > 0;
    return hasBlockType && hasChannel;
  } catch {
    return false;
  }
}

function readInlineSnapshotFromDom(): GitGraphSnapshot | null {
  try {
    const scriptEl = document.getElementById(INLINE_SNAPSHOT_SCRIPT_ID);
    if (!scriptEl) return null;
    const rawText = scriptEl.textContent?.trim();
    if (!rawText) return null;
    const parsed: unknown = JSON.parse(rawText);
    return parseGitGraphSnapshot(parsed);
  } catch {
    return null;
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      reject(new Error(`Blockit handshake timed out after ${ms}ms`));
    }, ms);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        window.clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export function normalizeLocale(raw: string | undefined): UiLocale {
  if (raw && raw.toLowerCase().startsWith('zh')) return 'zh-CN';
  return 'en-US';
}

export function detectPreferredLocale(
  search: string = window.location.search,
  hostLocale?: string,
): UiLocale {
  const params = new URLSearchParams(search);
  const explicit = params.get('lang')?.trim();
  if (explicit) {
    return normalizeLocale(explicit);
  }
  if (hostLocale && hostLocale.trim().length > 0) {
    return normalizeLocale(hostLocale);
  }
  const browserLang =
    navigator.language ||
    (Array.isArray(navigator.languages) ? navigator.languages[0] : undefined);
  return normalizeLocale(browserLang);
}

function extractPlainTextFromBlock(
  api: DocMiniApp,
  block: BlockSnapshot,
): string {
  const data = block.data as Partial<TextBlockData> | undefined;
  if (!data) return '';

  try {
    if (api.Block?.TextBlock?.getPlainText) {
      const text = api.Block.TextBlock.getPlainText(data as TextBlockData);
      if (typeof text === 'string' && text.length > 0) return text;
    }
  } catch {
    // Fallback to raw block fields below
  }

  if (typeof data.plain_text === 'string' && data.plain_text.length > 0) {
    return data.plain_text;
  }

  const elements = data.text?.elements;
  if (Array.isArray(elements)) {
    const parts: string[] = [];
    for (const element of elements) {
      if (element && 'text_run' in element && typeof element.text_run?.content === 'string') {
        parts.push(element.text_run.content);
      }
    }
    return parts.join('');
  }

  return '';
}

async function readSnapshotFromDocument(
  api: DocMiniApp,
  docRef: DocumentRef,
): Promise<GitGraphSnapshot | null> {
  try {
    const root = await api.Document.getRootBlock(docRef);
    const queue: BlockSnapshot[] = [];
    if (Array.isArray(root.childSnapshots)) {
      queue.push(...root.childSnapshots);
    }

    const visited = new Set<number>();
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (visited.has(current.id)) continue;
      visited.add(current.id);

      const blockType = String(current.type ?? '').toLowerCase();
      if (blockType === 'code' || blockType === 'text') {
        let plain = extractPlainTextFromBlock(api, current);
        if (!plain && current.ref && api.Block?.getBlock) {
          try {
            const hydrated = await api.Block.getBlock(current.ref);
            plain = extractPlainTextFromBlock(api, hydrated);
          } catch {
            // Ignore unreadable block
          }
        }
        if (plain.trim().startsWith(GIT_GRAPH_DATA_MARKER)) {
          const parsed = extractSnapshotFromBlockText(plain);
          if (parsed) return parsed;
        }
      }

      if (Array.isArray(current.childSnapshots) && current.childSnapshots.length > 0) {
        queue.push(...current.childSnapshots);
      }
    }
  } catch {
    // Fall through to Record fallback
  }

  try {
    const record = await api.Record.getRecord();
    return extractSnapshotFromRecord(record);
  } catch {
    return null;
  }
}

function extractSnapshotFromRecord(record: unknown): GitGraphSnapshot | null {
  if (!record || typeof record !== 'object') return null;
  const candidate = (record as Record<string, unknown>).snapshot ?? record;
  if (typeof candidate === 'string') {
    return extractSnapshotFromBlockText(candidate);
  }
  return parseGitGraphSnapshot(candidate);
}

/**
 * Boots the All-in-One HTML5 Project Board across all three supported runtimes:
 * 1. Instant zero-latency `<html5-block>` mode when `#specovo-git-graph-data` inline JSON is present
 * 2. Live Feishu Docs `BlockitClient` (`opdev`) mode when embedded inside a custom Docs Add-on iframe
 * 3. Standalone browser preview / test harness mode (`?demo=1`, `?preview=1`, or top-level window)
 */
export async function initializeHostBridge(callbacks: BridgeCallbacks): Promise<HostBridge> {
  const params = new URLSearchParams(window.location.search);
  const forceDemo = params.get('demo') === '1' || params.get('preview') === '1';
  const inIframe = window.parent !== window;

  let lastContentHash: string | null = null;
  let lastHeightSent = 0;

  const emitSnapshot = (snapshot: GitGraphSnapshot, source: 'initial' | 'live'): void => {
    if (source === 'live' && snapshot.contentHash && snapshot.contentHash === lastContentHash) {
      return;
    }
    lastContentHash = snapshot.contentHash || `${snapshot.project}:${snapshot.syncedAt}`;
    callbacks.onSnapshot(snapshot, source);
  };

  const registerWindowHarness = (mode: HostBridgeMode): void => {
    window.__SPECOVO_GIT_GRAPH_HOST__ = {
      pushSnapshot: (raw: unknown): boolean => {
        const parsed =
          typeof raw === 'string'
            ? extractSnapshotFromBlockText(raw)
            : parseGitGraphSnapshot(raw);
        if (!parsed) return false;
        emitSnapshot(parsed, 'live');
        return true;
      },
      setDarkMode: (isDark: boolean): void => {
        callbacks.onDarkMode(Boolean(isDark));
      },
      setLocale: (locale: UiLocale): void => {
        callbacks.onLocale(normalizeLocale(locale));
      },
      getState: () => {
        const ui = callbacks.getUiState?.() ?? { drawerOpen: false, expandedCapsules: [] };
        return {
          mode,
          contentHash: lastContentHash,
          drawerOpen: ui.drawerOpen,
          expandedCapsules: ui.expandedCapsules,
        };
      },
    };
  };

  const bindSystemThemeAndLocale = (): (() => void) => {
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    callbacks.onDarkMode(mediaQuery.matches);
    const handleMediaChange = (event: MediaQueryListEvent): void => {
      callbacks.onDarkMode(event.matches);
    };
    mediaQuery.addEventListener('change', handleMediaChange);
    callbacks.onLocale(detectPreferredLocale(window.location.search));
    return () => {
      mediaQuery.removeEventListener('change', handleMediaChange);
    };
  };

  const openWindowExternalUrl = async (url: string): Promise<boolean> => {
    if (!isSafeExternalUrl(url)) return false;
    window.open(url, '_blank', 'noopener,noreferrer');
    return true;
  };

  const toggleDocumentFullscreen = async (enter: boolean): Promise<boolean> => {
    try {
      if (enter && !document.fullscreenElement && document.documentElement.requestFullscreen) {
        await document.documentElement.requestFullscreen();
        return true;
      }
      if (!enter && document.fullscreenElement && document.exitFullscreen) {
        await document.exitFullscreen();
        return false;
      }
    } catch {
      // Ignore headless/sandboxed iframe fullscreen rejections
    }
    return Boolean(document.fullscreenElement);
  };

  // 1. Instant zero-latency `<html5-block>` mode: check embedded inline JSON FIRST
  //    before touching `BlockitClient` so Feishu's built-in HTML5 block boots synchronously in 0ms!
  if (!forceDemo) {
    const inlineSnapshot = readInlineSnapshotFromDom();
    if (inlineSnapshot) {
      registerWindowHarness('html5-block');
      const unbindMedia = bindSystemThemeAndLocale();
      emitSnapshot(inlineSnapshot, 'initial');
      return {
        mode: 'html5-block',
        updateHeight: (): void => {
          // Height is governed by `<meta name="html-box-height-mode" content="viewport">`
        },
        toggleFullscreen: toggleDocumentFullscreen,
        openExternalUrl: openWindowExternalUrl,
        destroy: unbindMedia,
      };
    }
  }

  // 2. Custom `opdev` Feishu Docs Add-on iframe mode (`BlockitClient`)
  if (inIframe && !forceDemo) {
    const isFeishuHost = hasFeishuBlockitDescriptor();
    const handshakeTimeoutMs = FEISHU_HANDSHAKE_TIMEOUT_MS;
    let client: BlockitClient | null = null;
    try {
      client = new BlockitClient();
      const api = client.initAPI();

      await withTimeout(api.LifeCycle.notifyAppReady(), handshakeTimeoutMs);
      const docRef = await withTimeout(api.getActiveDocumentRef(), handshakeTimeoutMs);

      registerWindowHarness('feishu');

      try {
        const isDark = await withTimeout(api.Env.DarkMode.getIsDarkMode(), handshakeTimeoutMs);
        callbacks.onDarkMode(Boolean(isDark));
      } catch {
        callbacks.onDarkMode(window.matchMedia('(prefers-color-scheme: dark)').matches);
      }

      try {
        const lang = await withTimeout(api.Env.Language.getLanguage(), handshakeTimeoutMs);
        callbacks.onLocale(detectPreferredLocale(window.location.search, lang));
      } catch {
        callbacks.onLocale(detectPreferredLocale(window.location.search));
      }

      const initial = await readSnapshotFromDocument(api, docRef);
      if (initial) {
        emitSnapshot(initial, 'initial');
      } else {
        callbacks.onWaiting?.('syncing');
      }

      let debounceTimer: number | null = null;
      const scheduleRescan = (): void => {
        if (debounceTimer !== null) window.clearTimeout(debounceTimer);
        debounceTimer = window.setTimeout(() => {
          debounceTimer = null;
          void readSnapshotFromDocument(api, docRef).then((next) => {
            if (next) emitSnapshot(next, 'live');
          });
        }, DOC_CHANGE_DEBOUNCE_MS);
      };

      const onDocChange = (): void => {
        scheduleRescan();
      };
      const onRecordChange = (record: Record<string, unknown>): void => {
        const parsed = extractSnapshotFromRecord(record);
        if (parsed) {
          emitSnapshot(parsed, 'live');
        } else {
          scheduleRescan();
        }
      };
      const onDarkModeChange = (isDark: boolean): void => {
        callbacks.onDarkMode(Boolean(isDark));
      };

      void api.Events.onDocumentChange(docRef, onDocChange).catch(() => {});
      void api.Record.onRecordChange(onRecordChange).catch(() => {});
      void api.Env.DarkMode.onDarkModeChange(onDarkModeChange).catch(() => {});

      const blockitClient = client;
      return {
        mode: 'feishu',
        updateHeight: (heightPx: number): void => {
          const rounded = Math.max(360, Math.min(2400, Math.ceil(heightPx)));
          if (Math.abs(rounded - lastHeightSent) < 4) return;
          lastHeightSent = rounded;
          void api.Bridge.updateHeight(rounded).catch(() => {});
        },
        toggleFullscreen: async (enter: boolean): Promise<boolean> => {
          try {
            if (enter) {
              if (api.Service?.Fullscreen?.enterFullscreen) {
                await api.Service.Fullscreen.enterFullscreen();
              } else if (api.View?.Action?.requestFullscreen) {
                await api.View.Action.requestFullscreen({});
              }
            } else {
              if (api.Service?.Fullscreen?.exitFullscreen) {
                await api.Service.Fullscreen.exitFullscreen();
              } else if (api.View?.Action?.exitFullscreen) {
                await api.View.Action.exitFullscreen();
              }
            }
            return enter;
          } catch {
            return false;
          }
        },
        openExternalUrl: async (url: string): Promise<boolean> => {
          if (!isSafeExternalUrl(url)) return false;
          try {
            await api.Service.Hyperlink.open(url);
            return true;
          } catch {
            return false;
          }
        },
        destroy: (): void => {
          if (debounceTimer !== null) window.clearTimeout(debounceTimer);
          void api.Events.offDocumentChange(docRef, onDocChange).catch(() => {});
          void api.Record.offRecordChange(onRecordChange).catch(() => {});
          void api.Env.DarkMode.offDarkModeChange(onDarkModeChange).catch(() => {});
          blockitClient.destroy();
        },
      };
    } catch {
      client?.destroy();
      const mode: HostBridgeMode = isFeishuHost ? 'feishu' : 'standalone';
      registerWindowHarness(mode);
      const unbindMedia = bindSystemThemeAndLocale();

      const injected = window.__SPECOVO_INITIAL_SNAPSHOT__
        ? parseGitGraphSnapshot(window.__SPECOVO_INITIAL_SNAPSHOT__)
        : null;
      if (injected) {
        emitSnapshot(injected, 'initial');
      } else {
        callbacks.onWaiting?.('timeout');
      }

      return {
        mode,
        updateHeight: (): void => {},
        toggleFullscreen: async (): Promise<boolean> => false,
        openExternalUrl: openWindowExternalUrl,
        destroy: unbindMedia,
      };
    }
  }

  // 3. Standalone browser preview / test harness mode
  registerWindowHarness('standalone');
  const unbindMedia = bindSystemThemeAndLocale();

  const injected = window.__SPECOVO_INITIAL_SNAPSHOT__
    ? parseGitGraphSnapshot(window.__SPECOVO_INITIAL_SNAPSHOT__)
    : null;
  if (injected) {
    emitSnapshot(injected, 'initial');
  } else if (typeof __SPECOVO_INCLUDE_DEMO__ !== 'undefined' && __SPECOVO_INCLUDE_DEMO__) {
    emitSnapshot(DEMO_GIT_GRAPH_SNAPSHOT, 'initial');
  } else {
    callbacks.onWaiting?.('syncing');
  }

  return {
    mode: 'standalone',
    updateHeight: (): void => {},
    toggleFullscreen: toggleDocumentFullscreen,
    openExternalUrl: openWindowExternalUrl,
    destroy: unbindMedia,
  };
}
