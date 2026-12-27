import './app.css';
import { mount } from 'svelte';
import App from './App.svelte';

const INLINE_STYLES_SCRIPT_ID = 'specovo-git-graph-css';

/**
 * Self-healing stylesheet recovery for hosts (such as Feishu Cloud Docs `<html5-block>`)
 * that strip, rewrite, or isolate `<head><style>` during HTML hydration.
 * Checks whether `.app-shell` already has its stylesheet-defined `display: flex`, and if not,
 * hydrates CSS from `#specovo-git-graph-css` via both Constructable Stylesheets
 * (`adoptedStyleSheets`) and a fallback `<style>` node using safe `textContent` assignment.
 */
export function ensureStylesApplied(appRoot: HTMLElement): boolean {
  if (window.getComputedStyle(appRoot).display === 'flex') {
    return true;
  }

  const rootNode = appRoot.getRootNode();
  const cssScript =
    document.getElementById(INLINE_STYLES_SCRIPT_ID) ??
    (rootNode instanceof ShadowRoot ? rootNode.getElementById(INLINE_STYLES_SCRIPT_ID) : null);
  const rawJson = cssScript?.textContent?.trim();
  if (!rawJson) {
    return false;
  }

  let cssText: string;
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (typeof parsed !== 'string' || parsed.length === 0) {
      return false;
    }
    cssText = parsed;
  } catch {
    return false;
  }

  if (
    typeof CSSStyleSheet !== 'undefined' &&
    typeof CSSStyleSheet.prototype.replaceSync === 'function' &&
    rootNode &&
    'adoptedStyleSheets' in rootNode
  ) {
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(cssText);
      const target = rootNode as Document | ShadowRoot;
      target.adoptedStyleSheets = [...target.adoptedStyleSheets, sheet];
    } catch {
      // Fall through to <style> element fallback below
    }
  }

  const container: ParentNode | null =
    appRoot.parentElement ?? (rootNode instanceof ShadowRoot ? rootNode : document.body);
  if (container && !container.querySelector('style[data-specovo-fallback-styles="1"]')) {
    const styleEl = document.createElement('style');
    styleEl.setAttribute('data-specovo-fallback-styles', '1');
    styleEl.textContent = cssText;
    container.appendChild(styleEl);
  }

  return window.getComputedStyle(appRoot).display === 'flex';
}

const target = document.getElementById('app');
if (target) {
  ensureStylesApplied(target);
  mount(App, { target });
}
