import fs from 'node:fs';
import path from 'node:path';
import { defineExtension, section, type Extension } from '@earendil-works/pi-durable';

export interface LoadedPiSkill {
  readonly name: string;
  readonly description: string;
  readonly filePath: string;
  readonly baseDir: string;
  readonly disableModelInvocation: boolean;
}

export interface ParsedSkillFrontmatter {
  readonly frontmatter: Record<string, string | boolean>;
  readonly body: string;
}

function unescapeDoubleQuoted(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1]!;
      switch (next) {
        case 'n':
          out += '\n';
          break;
        case 'r':
          out += '\r';
          break;
        case 't':
          out += '\t';
          break;
        case '"':
          out += '"';
          break;
        case '\\':
          out += '\\';
          break;
        default:
          out += next;
          break;
      }
      i += 1;
    } else {
      out += ch;
    }
  }
  return out;
}

function parseScalarValue(raw: string): string | boolean {
  const trimmed = raw.trim();
  if (trimmed === 'true') {
    return true;
  }
  if (trimmed === 'false') {
    return false;
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return unescapeDoubleQuoted(trimmed.slice(1, -1));
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function foldBlockScalarLines(lines: readonly string[], mode: 'folded' | 'literal', chomp: 'strip' | 'clip' | 'keep'): string {
  let minIndent = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    if (line.trim().length === 0) {
      continue;
    }
    const indent = line.match(/^ */)?.[0].length ?? 0;
    if (indent < minIndent) {
      minIndent = indent;
    }
  }
  if (!Number.isFinite(minIndent)) {
    return '';
  }

  const dedented = lines.map((line) => (line.trim().length === 0 ? '' : line.slice(minIndent)));

  // Trim trailing empty lines for strip/clip handling.
  let end = dedented.length;
  while (end > 0 && dedented[end - 1] === '') {
    end -= 1;
  }
  const core = dedented.slice(0, end);
  const trailingBlankCount = dedented.length - end;

  let text: string;
  if (mode === 'literal') {
    text = core.join('\n');
  } else {
    const paragraphs: string[] = [];
    let currentParagraph: string[] = [];
    for (const line of core) {
      if (line === '') {
        if (currentParagraph.length > 0) {
          paragraphs.push(currentParagraph.join(' '));
          currentParagraph = [];
        }
        paragraphs.push('');
      } else {
        currentParagraph.push(line.trim());
      }
    }
    if (currentParagraph.length > 0) {
      paragraphs.push(currentParagraph.join(' '));
    }
    text = paragraphs.join('\n');
  }

  if (chomp === 'keep' && trailingBlankCount > 0) {
    text += '\n'.repeat(trailingBlankCount);
  }
  return text.trim();
}

/**
 * Zero-dependency YAML frontmatter parser compatible with `agentskills.io` / Pi `SKILL.md` files.
 * Supports single-line unquoted/quoted scalars, booleans (`disable-model-invocation`),
 * YAML block scalars (`>-`, `>`, `|+`, `|-`, `|`, `>+`), and ignores nested maps like `metadata:`.
 */
export function parseSkillFrontmatter(markdown: string): ParsedSkillFrontmatter {
  const normalized = markdown.replace(/^\uFEFF/, '');
  const lines = normalized.split(/\r?\n/);
  if (lines.length === 0 || lines[0]!.trim() !== '---') {
    return { frontmatter: {}, body: normalized };
  }

  let closingIndex = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]!.trim() === '---') {
      closingIndex = i;
      break;
    }
  }

  if (closingIndex === -1) {
    return { frontmatter: {}, body: normalized };
  }

  const frontmatterLines = lines.slice(1, closingIndex);
  const body = lines.slice(closingIndex + 1).join('\n').replace(/^\n+/, '');
  const frontmatter: Record<string, string | boolean> = {};

  let i = 0;
  while (i < frontmatterLines.length) {
    const line = frontmatterLines[i]!;
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      i += 1;
      continue;
    }

    // Skip indented lines belonging to nested YAML structures (e.g. `metadata:`).
    if (/^[ \t]/.test(line)) {
      i += 1;
      continue;
    }

    const match = /^([A-Za-z0-9_.-]+)\s*:(.*)$/.exec(line);
    if (!match) {
      i += 1;
      continue;
    }

    const key = match[1]!;
    const rawRest = match[2]!.trim();

    // Block scalar (`>`, `>-`, `>+`, `|`, `|-`, `|+`)
    const blockMatch = /^([>|])([-+])?$/.exec(rawRest);
    if (blockMatch) {
      const mode = blockMatch[1] === '|' ? 'literal' : 'folded';
      const chomp =
        blockMatch[2] === '-' ? 'strip' : blockMatch[2] === '+' ? 'keep' : 'clip';
      const blockLines: string[] = [];
      i += 1;
      while (i < frontmatterLines.length) {
        const nextLine = frontmatterLines[i]!;
        if (nextLine.trim().length === 0 || /^[ \t]/.test(nextLine)) {
          blockLines.push(nextLine);
          i += 1;
        } else {
          break;
        }
      }
      frontmatter[key] = foldBlockScalarLines(blockLines, mode, chomp);
      continue;
    }

    // Empty value -> likely a nested map (e.g. `metadata:`); skip its indented children.
    if (rawRest.length === 0) {
      i += 1;
      while (i < frontmatterLines.length) {
        const nextLine = frontmatterLines[i]!;
        if (nextLine.trim().length === 0 || /^[ \t]/.test(nextLine)) {
          i += 1;
        } else {
          break;
        }
      }
      continue;
    }

    // Inline scalar (with optional indented plain continuation lines when unquoted).
    const parsed = parseScalarValue(rawRest);
    if (
      typeof parsed === 'string' &&
      !rawRest.startsWith('"') &&
      !rawRest.startsWith("'")
    ) {
      const contParts = [parsed];
      i += 1;
      while (i < frontmatterLines.length) {
        const nextLine = frontmatterLines[i]!;
        if (/^[ \t]+\S/.test(nextLine)) {
          contParts.push(nextLine.trim());
          i += 1;
        } else {
          break;
        }
      }
      frontmatter[key] = contParts.join(' ');
      continue;
    }

    frontmatter[key] = parsed;
    i += 1;
  }

  return { frontmatter, body };
}

function loadSkillFile(skillMdPath: string): LoadedPiSkill | undefined {
  let content: string;
  try {
    content = fs.readFileSync(skillMdPath, 'utf8');
  } catch {
    return undefined;
  }

  const { frontmatter } = parseSkillFrontmatter(content);
  const resolvedFilePath = path.resolve(skillMdPath);
  const baseDir = path.dirname(resolvedFilePath);

  const rawName = typeof frontmatter.name === 'string' ? frontmatter.name.trim() : '';
  const name = rawName || path.basename(baseDir);
  const description =
    typeof frontmatter.description === 'string' ? frontmatter.description.trim() : '';

  if (!name || !description) {
    return undefined;
  }

  const rawDisable = frontmatter['disable-model-invocation'];
  const disableModelInvocation = rawDisable === true || rawDisable === 'true';

  return {
    name,
    description,
    filePath: resolvedFilePath,
    baseDir,
    disableModelInvocation,
  };
}

interface CachedSkillsDirEntry {
  readonly signature: string;
  readonly skills: readonly LoadedPiSkill[];
}

const MAX_SKILLS_DIR_CACHE_ENTRIES = 64;
const skillsDirCache = new Map<string, CachedSkillsDirEntry>();

function computeSkillsTreeSignature(resolvedRoot: string, rootStat: fs.Stats): string | undefined {
  const parts: string[] = [`root:${rootStat.mtimeMs}`];
  const visitedRealDirs = new Set<string>();

  const walkSig = (currentDir: string): boolean => {
    let realDir: string;
    try {
      realDir = fs.realpathSync(currentDir);
    } catch {
      return false;
    }
    if (visitedRealDirs.has(realDir)) {
      return true;
    }
    visitedRealDirs.add(realDir);

    const skillMdCandidate = path.join(currentDir, 'SKILL.md');
    try {
      const mdStat = fs.statSync(skillMdCandidate);
      if (mdStat.isFile()) {
        parts.push(`md:${skillMdCandidate}:${mdStat.mtimeMs}:${mdStat.size}`);
        return true;
      }
    } catch {
      // No SKILL.md directly at `currentDir`; inspect subdirectories.
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return false;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') {
        continue;
      }
      const entryPath = path.join(currentDir, entry.name);
      let isDir = entry.isDirectory();
      if (!isDir && entry.isSymbolicLink()) {
        try {
          isDir = fs.statSync(entryPath).isDirectory();
        } catch {
          isDir = false;
        }
      }
      if (isDir) {
        parts.push(`dir:${entry.name}`);
        if (!walkSig(entryPath)) {
          return false;
        }
      }
    }
    return true;
  };

  return walkSig(resolvedRoot) ? parts.join('|') : undefined;
}

/**
 * Recursively discovers `<subdir>/SKILL.md` under `dirPath` following Pi's `agentskills.io`
 * rules: once a directory contains `SKILL.md`, it is loaded as a skill and NOT recursed into
 * (so `references/*.md` files inside skill directories are never treated as top-level skills).
 * Results are cached per `resolvedRoot` and invalidated automatically whenever any subdirectory
 * or `SKILL.md` `(mtimeMs, size)` changes.
 */
export function loadSkillsFromDir(dirPath: string): LoadedPiSkill[] {
  if (!dirPath || !fs.existsSync(dirPath)) {
    return [];
  }

  const resolvedRoot = path.resolve(dirPath);
  let rootStat: fs.Stats;
  try {
    rootStat = fs.statSync(resolvedRoot);
  } catch {
    skillsDirCache.delete(resolvedRoot);
    return [];
  }
  if (!rootStat.isDirectory()) {
    skillsDirCache.delete(resolvedRoot);
    return [];
  }

  const signature = computeSkillsTreeSignature(resolvedRoot, rootStat);
  if (signature !== undefined) {
    const cached = skillsDirCache.get(resolvedRoot);
    if (cached && cached.signature === signature) {
      return [...cached.skills];
    }
  }

  const skills: LoadedPiSkill[] = [];
  const visitedRealDirs = new Set<string>();

  const walk = (currentDir: string): void => {
    let realDir: string;
    try {
      realDir = fs.realpathSync(currentDir);
    } catch {
      return;
    }
    if (visitedRealDirs.has(realDir)) {
      return;
    }
    visitedRealDirs.add(realDir);

    const skillMdCandidate = path.join(currentDir, 'SKILL.md');
    if (fs.existsSync(skillMdCandidate)) {
      try {
        if (fs.statSync(skillMdCandidate).isFile()) {
          const loaded = loadSkillFile(skillMdCandidate);
          if (loaded) {
            skills.push(loaded);
          }
          // Do NOT recurse inside a skill directory (prevents `references/*.md` discovery).
          return;
        }
      } catch {
        // Ignore stat failures.
      }
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') {
        continue;
      }
      const entryPath = path.join(currentDir, entry.name);
      let isDir = entry.isDirectory();
      if (!isDir && entry.isSymbolicLink()) {
        try {
          isDir = fs.statSync(entryPath).isDirectory();
        } catch {
          isDir = false;
        }
      }
      if (isDir) {
        walk(entryPath);
      }
    }
  };

  walk(resolvedRoot);
  skills.sort((a, b) => a.name.localeCompare(b.name));
  if (signature !== undefined) {
    if (skillsDirCache.size >= MAX_SKILLS_DIR_CACHE_ENTRIES && !skillsDirCache.has(resolvedRoot)) {
      const oldestKey = skillsDirCache.keys().next().value;
      if (oldestKey !== undefined) {
        skillsDirCache.delete(oldestKey);
      }
    }
    skillsDirCache.set(resolvedRoot, {
      signature,
      skills: [...skills],
    });
  }
  return skills;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Formats discovered skills into the standard `agentskills.io` / Pi `<available_skills>` XML
 * block for progressive on-demand loading via `read` (or `bash`), excluding skills marked
 * `disableModelInvocation: true`.
 */
export function formatSkillsForPrompt(
  skills: readonly LoadedPiSkill[],
  fileReadTool: 'read' | 'bash' = 'read',
): string {
  const visible = skills.filter((skill) => !skill.disableModelInvocation);
  if (visible.length === 0) {
    return '';
  }

  const readInstruction =
    fileReadTool === 'bash'
      ? "Use bash (e.g. cat) to load a skill's file when the task matches its description."
      : "Use the read tool to load a skill's file when the task matches its description.";

  const lines = [
    'The following skills provide specialized instructions for specific tasks.',
    readInstruction,
    'When a skill file references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.',
    '',
    '<available_skills>',
  ];

  for (const skill of visible) {
    lines.push('  <skill>');
    lines.push(`    <name>${escapeXml(skill.name)}</name>`);
    lines.push(`    <description>${escapeXml(skill.description)}</description>`);
    lines.push(`    <location>${escapeXml(skill.filePath)}</location>`);
    lines.push('  </skill>');
  }

  lines.push('</available_skills>');
  return lines.join('\n');
}

export interface CreatePiSkillsExtensionOptions {
  readonly name?: string;
  readonly getSkillDirs: () => readonly (string | undefined)[];
  readonly filterSkill?: (skill: LoadedPiSkill) => boolean;
  readonly fileReadTool?: 'read' | 'bash';
}

/**
 * Creates a `@earendil-works/pi-durable` extension that dynamically scans configured skill
 * directories and injects an untagged `agentskills.io` `<available_skills>` prompt section.
 */
export function createPiSkillsExtension(
  options: CreatePiSkillsExtensionOptions,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Extension<any> {
  return defineExtension({
    name: options.name ?? 'skills',
    sections: [
      section(
        'skills',
        () => {
          const seen = new Map<string, LoadedPiSkill>();
          for (const dir of options.getSkillDirs()) {
            if (!dir) {
              continue;
            }
            for (const skill of loadSkillsFromDir(dir)) {
              if (!seen.has(skill.name)) {
                seen.set(skill.name, skill);
              }
            }
          }

          let skills = [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
          if (options.filterSkill) {
            skills = skills.filter(options.filterSkill);
          }

          const formatted = formatSkillsForPrompt(skills, options.fileReadTool ?? 'read');
          return formatted.length > 0 ? formatted : undefined;
        },
        { tag: false },
      ),
    ],
  });
}
