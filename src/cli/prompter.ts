import readline from 'node:readline';
import { Writable } from 'node:stream';

export interface SelectOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
  readonly badge?: string;
}

export interface SelectPromptOptions {
  readonly title: string;
  readonly options: readonly SelectOption[];
  readonly initialValue?: string;
  readonly allowCustom?: boolean;
  readonly searchable?: boolean;
  readonly placeholder?: string;
  readonly maxVisible?: number;
}

export interface SetupPrompter {
  ask(question: string, options?: { readonly secret?: boolean }): Promise<string>;
  select?(options: SelectPromptOptions): Promise<string>;
  close?(): void;
}

const KEYPRESS_INITIALIZED = new WeakSet<NodeJS.ReadableStream>();

function isSubsequence(needle: string, haystack: string): boolean {
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi += 1) {
    if (haystack[hi] === needle[ni]) {
      ni += 1;
    }
  }
  return ni === needle.length;
}

export function filterSelectOptions(
  options: readonly SelectOption[],
  rawQuery: string,
  allowCustom = false,
): SelectOption[] {
  const query = rawQuery.trim().toLowerCase();
  if (query.length === 0) {
    return [...options];
  }
  const scored: Array<{ option: SelectOption; score: number; index: number }> = [];
  let hasExactValue = false;
  options.forEach((option, index) => {
    const val = option.value.toLowerCase();
    const label = option.label.toLowerCase();
    const desc = (option.description ?? '').toLowerCase();
    const badge = (option.badge ?? '').toLowerCase();
    if (val === query) {
      hasExactValue = true;
      scored.push({ option, score: 0, index });
    } else if (val.startsWith(query)) {
      scored.push({ option, score: 1, index });
    } else if (label.startsWith(query)) {
      scored.push({ option, score: 2, index });
    } else if (
      val.includes(query) ||
      label.includes(query) ||
      desc.includes(query) ||
      badge.includes(query)
    ) {
      scored.push({ option, score: 3, index });
    } else if (isSubsequence(query, val) || isSubsequence(query, label)) {
      scored.push({ option, score: 4, index });
    }
  });
  scored.sort((a, b) => a.score - b.score || a.index - b.index);
  const result = scored.map((entry) => entry.option);
  if (allowCustom && !hasExactValue) {
    const trimmed = rawQuery.trim();
    result.push({
      value: trimmed,
      label: trimmed,
      description: 'use custom value',
    });
  }
  return result;
}

function truncateTerminalLine(line: string, maxCols: number): string {
  if (line.length <= maxCols) {
    return line;
  }
  return `${line.slice(0, Math.max(1, maxCols - 1))}…`;
}

export function createReadlineSetupPrompter(
  stdin: NodeJS.ReadableStream = process.stdin,
  stdout: { write(chunk: string): unknown; columns?: number } = process.stdout,
): SetupPrompter {
  const ttyStdin = stdin as NodeJS.ReadableStream & {
    isTTY?: boolean;
    setRawMode?: (mode: boolean) => unknown;
    isRaw?: boolean;
  };
  const isTty = Boolean(ttyStdin.isTTY);
  const canUseRawSelect = Boolean(isTty && typeof ttyStdin.setRawMode === 'function');
  let activeCleanup: (() => void) | undefined;

  const ask = (question: string, options?: { readonly secret?: boolean }): Promise<string> => {
    return new Promise((resolve, reject) => {
      let maskPrompt: string | undefined;
      let rl: readline.Interface | undefined;
      let settled = false;

      const mutableOutput = new Writable({
        write(chunk: Buffer | string, _encoding, callback) {
          const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
          if (maskPrompt === undefined) {
            stdout.write(text);
          } else if (text !== '\r\n' && text !== '\n' && text !== '\r') {
            const maskedLen = rl?.line.length ?? 0;
            stdout.write(`\r\x1b[2K${maskPrompt}${'*'.repeat(maskedLen)}`);
          }
          callback();
        },
      });

      rl = readline.createInterface({
        input: stdin,
        output: mutableOutput,
        terminal: isTty,
      });

      const finish = (fn: () => void) => {
        if (settled) {
          return;
        }
        settled = true;
        activeCleanup = undefined;
        fn();
      };

      const maskSecret = Boolean(options?.secret && isTty);
      const onClose = () => {
        finish(() => {
          maskPrompt = undefined;
          reject(new Error('Interactive setup cancelled (EOF on input)'));
        });
      };
      activeCleanup = () => {
        rl?.close();
      };
      rl.once('close', onClose);
      if (maskSecret) {
        stdout.write(question);
        maskPrompt = question;
      }
      rl.question(maskSecret ? '' : question, (answer) => {
        rl!.off('close', onClose);
        rl!.close();
        if (maskSecret) {
          maskPrompt = undefined;
          stdout.write('\n');
        }
        finish(() => resolve(answer));
      });
    });
  };

  const select = async (selectOpts: SelectPromptOptions): Promise<string> => {
    const items = selectOpts.options;
    if (items.length === 0) {
      if (selectOpts.allowCustom) {
        const suffix = selectOpts.initialValue ? ` [${selectOpts.initialValue}]` : '';
        const raw = (await ask(`${selectOpts.title}${suffix}: `)).trim();
        return raw.length > 0 ? raw : (selectOpts.initialValue ?? '');
      }
      throw new Error(`No selectable options available for "${selectOpts.title}"`);
    }

    if (!canUseRawSelect) {
      stdout.write(`${selectOpts.title}:\n`);
      items.forEach((opt, idx) => {
        const desc = opt.description ? ` — ${opt.description}` : '';
        const badge = opt.badge ? ` ${opt.badge}` : '';
        stdout.write(`  ${idx + 1}) ${opt.label}${desc}${badge}\n`);
      });
      const fallbackSuffix = selectOpts.initialValue ? ` [${selectOpts.initialValue}]` : '';
      const raw = (await ask(`  Select number or ID${fallbackSuffix}: `)).trim();
      if (!raw && selectOpts.initialValue) {
        return selectOpts.initialValue;
      }
      const asNum = Number.parseInt(raw, 10);
      if (!Number.isNaN(asNum) && asNum >= 1 && asNum <= items.length) {
        return items[asNum - 1]!.value;
      }
      const exact = items.find((opt) => opt.value.toLowerCase() === raw.toLowerCase());
      if (exact) {
        return exact.value;
      }
      if (selectOpts.allowCustom && raw.length > 0) {
        return raw;
      }
      throw new Error(`Invalid selection "${raw}"`);
    }

    return new Promise<string>((resolve, reject) => {
      if (!KEYPRESS_INITIALIZED.has(stdin)) {
        readline.emitKeypressEvents(stdin);
        KEYPRESS_INITIALIZED.add(stdin);
      }

      const maxVisible = Math.max(3, selectOpts.maxVisible ?? 10);
      const isSearchable =
        selectOpts.searchable ?? (items.length > 6 || Boolean(selectOpts.allowCustom));
      let query = '';
      let filtered = filterSelectOptions(items, query, selectOpts.allowCustom);
      let selectedIndex = Math.max(
        0,
        selectOpts.initialValue
          ? filtered.findIndex((opt) => opt.value === selectOpts.initialValue)
          : 0,
      );
      let renderedLineCount = 0;
      let settled = false;

      const clearMenu = () => {
        if (renderedLineCount > 1) {
          stdout.write(`\x1b[${renderedLineCount - 1}A`);
        }
        stdout.write('\r\x1b[J');
        renderedLineCount = 0;
      };

      const render = () => {
        clearMenu();
        const cols = Math.max(40, (stdout.columns ?? 80) - 2);
        const lines: string[] = [];

        const controlsHint = isSearchable
          ? '(type to search, ↑/↓ move, Tab complete, Enter select)'
          : '(↑/↓ move, Enter select)';
        lines.push(truncateTerminalLine(`${selectOpts.title} ${controlsHint}`, cols));

        if (isSearchable) {
          if (query.length > 0) {
            lines.push(truncateTerminalLine(`  > ${query}`, cols));
          } else {
            const ph = truncateTerminalLine(
              selectOpts.placeholder ?? 'filter...',
              Math.max(10, cols - 4),
            );
            lines.push(`  > \x1b[2m${ph}\x1b[22m`);
          }
        }

        if (filtered.length === 0) {
          lines.push('    (no matching entries)');
        } else {
          if (selectedIndex >= filtered.length) {
            selectedIndex = filtered.length - 1;
          }
          if (selectedIndex < 0) {
            selectedIndex = 0;
          }
          let windowStart = 0;
          if (filtered.length > maxVisible) {
            windowStart = Math.max(
              0,
              Math.min(
                selectedIndex - Math.floor(maxVisible / 2),
                filtered.length - maxVisible,
              ),
            );
          }
          const windowEnd = Math.min(filtered.length, windowStart + maxVisible);
          if (windowStart > 0) {
            lines.push(`    ↑ ${windowStart} more above`);
          }
          for (let i = windowStart; i < windowEnd; i += 1) {
            const opt = filtered[i]!;
            const prefix = i === selectedIndex ? '  ❯ ' : '    ';
            const desc = opt.description ? ` — ${opt.description}` : '';
            const badge = opt.badge ? ` ${opt.badge}` : '';
            lines.push(truncateTerminalLine(`${prefix}${opt.label}${desc}${badge}`, cols));
          }
          const remainingBelow = filtered.length - windowEnd;
          if (remainingBelow > 0) {
            lines.push(`    ↓ ${remainingBelow} more below`);
          }
        }

        stdout.write(lines.join('\n'));
        renderedLineCount = lines.length;
      };

      const prevRaw = Boolean(ttyStdin.isRaw);
      const cleanup = () => {
        stdin.off('keypress', onKeypress);
        stdin.off('end', onEnd);
        try {
          ttyStdin.setRawMode?.(prevRaw);
        } catch {
          // Ignore raw mode restore errors on closed TTY.
        }
        stdin.pause();
        activeCleanup = undefined;
      };

      const finishResolve = (chosen: SelectOption) => {
        if (settled) {
          return;
        }
        settled = true;
        clearMenu();
        cleanup();
        const desc = chosen.description ? ` (${chosen.description})` : '';
        stdout.write(`${selectOpts.title}: ${chosen.label}${desc}\n`);
        resolve(chosen.value);
      };

      const finishReject = (err: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearMenu();
        cleanup();
        reject(err);
      };

      const onEnd = () => {
        finishReject(new Error('Interactive setup cancelled (EOF on input)'));
      };

      const onKeypress = (
        str: string | undefined,
        key: { name?: string; ctrl?: boolean; meta?: boolean; shift?: boolean } | undefined,
      ) => {
        if (settled) {
          return;
        }
        const keyName = key?.name;
        if (key?.ctrl && keyName === 'c') {
          finishReject(new Error('Interactive setup cancelled'));
          return;
        }
        if (keyName === 'escape') {
          if (query.length > 0) {
            query = '';
            filtered = filterSelectOptions(items, query, selectOpts.allowCustom);
            selectedIndex = 0;
            render();
          } else {
            finishReject(new Error('Interactive setup cancelled'));
          }
          return;
        }
        if (keyName === 'return' || keyName === 'enter') {
          const chosen = filtered[selectedIndex];
          if (chosen) {
            finishResolve(chosen);
          } else if (selectOpts.allowCustom && query.trim().length > 0) {
            const val = query.trim();
            finishResolve({ value: val, label: val });
          }
          return;
        }
        if (keyName === 'up' || (key?.ctrl && keyName === 'p')) {
          if (filtered.length > 0) {
            selectedIndex = (selectedIndex - 1 + filtered.length) % filtered.length;
            render();
          }
          return;
        }
        if (keyName === 'down' || (key?.ctrl && keyName === 'n')) {
          if (filtered.length > 0) {
            selectedIndex = (selectedIndex + 1) % filtered.length;
            render();
          }
          return;
        }
        if (!isSearchable) {
          return;
        }
        if (keyName === 'tab') {
          const current = filtered[selectedIndex];
          if (current) {
            query = current.value;
            filtered = filterSelectOptions(items, query, selectOpts.allowCustom);
            selectedIndex = 0;
            render();
          }
          return;
        }
        if (keyName === 'backspace') {
          if (query.length > 0) {
            query = query.slice(0, -1);
            filtered = filterSelectOptions(items, query, selectOpts.allowCustom);
            selectedIndex = 0;
            render();
          }
          return;
        }
        if (key?.ctrl && (keyName === 'u' || keyName === 'w')) {
          if (query.length > 0) {
            query = '';
            filtered = filterSelectOptions(items, query, selectOpts.allowCustom);
            selectedIndex = 0;
            render();
          }
          return;
        }
        if (str && !key?.ctrl && !key?.meta && str >= ' ' && str !== '\x7f') {
          query += str;
          filtered = filterSelectOptions(items, query, selectOpts.allowCustom);
          selectedIndex = 0;
          render();
        }
      };

      activeCleanup = () => finishReject(new Error('Interactive setup cancelled'));
      ttyStdin.setRawMode?.(true);
      stdin.resume();
      stdin.on('keypress', onKeypress);
      stdin.once('end', onEnd);
      render();
    });
  };

  return {
    ask,
    select,
    close(): void {
      activeCleanup?.();
    },
  };
}
