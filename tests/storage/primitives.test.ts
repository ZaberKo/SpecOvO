import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as feishu from '../../src/feishu/index.js';
import {
  ApprovalCardsController,
  buildMergedDeliveryCard,
} from '../../src/feishu/cards/index.js';
import type { FeishuSdkClient } from '../../src/feishu/types.js';
import {
  HERDR_INTEGRATION_TARGETS,
  PathSecurityError,
  TERMINAL_TASK_STAGES,
  TURN_EVENT_OBSERVER_SYMBOL,
  assertPathWithinBoundary,
  attachTurnEventObserver,
  decodeDurableSessionKey,
  doPathsOverlap,
  encodeDurableSessionKey,
  extractTurnEventObserver,
  formatDuration,
  formatToolBlock,
  isActiveChangeStage,
  isExecutableFileSync,
  isPathEqualOrInside,
  normalizeDisplayPaths,
  parseHerdrIntegrationStatus,
  resolveExecutableOnPath,
  resolveHerdrBinary,
  stripRawDiffWalls,
} from '../../src/storage/index.js';

describe('Task 1.1: cross-layer primitives and public seams', () => {
  it('validates lexical and symlink-aware path boundaries, overlap, and base64url durable keys', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-primitives-path-'));
    try {
      const boundary = path.join(root, 'workspace');
      const outside = path.join(root, 'outside');
      await fs.mkdir(path.join(boundary, 'nested'), { recursive: true });
      await fs.mkdir(outside, { recursive: true });

      expect(isPathEqualOrInside(boundary, boundary)).toBe(true);
      expect(isPathEqualOrInside(path.join(boundary, 'nested'), boundary)).toBe(true);
      expect(isPathEqualOrInside(`${boundary}-evil`, boundary)).toBe(false);

      expect(doPathsOverlap(boundary, path.join(boundary, 'nested'))).toBe(true);
      expect(doPathsOverlap(boundary, outside)).toBe(false);

      const aliasLink = path.join(root, 'alias-to-nested');
      await fs.symlink(path.join(boundary, 'nested'), aliasLink);
      expect(doPathsOverlap(boundary, aliasLink)).toBe(true);
      expect(doPathsOverlap(boundary, aliasLink, { checkRealPathIfExists: false })).toBe(false);

      // Boolean 3rd arg backward compatibility
      expect(assertPathWithinBoundary(boundary, boundary, true)).toBe(path.resolve(boundary));
      expect(() => assertPathWithinBoundary(boundary, boundary, false)).toThrow(PathSecurityError);

      // Symlink escape on existing ancestor for not-yet-created file
      const escapeDirLink = path.join(boundary, 'escape-dir');
      await fs.symlink(outside, escapeDirLink);
      expect(() =>
        assertPathWithinBoundary(boundary, path.join(escapeDirLink, 'new-file.txt'), {
          checkRealPathIfExists: true,
        }),
      ).toThrow(PathSecurityError);

      // Dangling symlink pointing outside boundary
      const danglingEscape = path.join(boundary, 'dangling-escape.txt');
      await fs.symlink(path.join(outside, 'nonexistent.txt'), danglingEscape);
      expect(() =>
        assertPathWithinBoundary(boundary, danglingEscape, {
          checkRealPathIfExists: true,
        }),
      ).toThrow(PathSecurityError);

      // Valid non-existent child inside real boundary succeeds
      const safeFuture = path.join(boundary, 'nested', 'future', 'doc.md');
      expect(
        assertPathWithinBoundary(boundary, safeFuture, { checkRealPathIfExists: true }),
      ).toBe(path.resolve(safeFuture));

      // Strict round-trip durable key encoding/decoding
      const encoded = encodeDurableSessionKey('oc_chat_1:omt_thread_9');
      expect(decodeDurableSessionKey(encoded)).toBe('oc_chat_1:omt_thread_9');
      expect(decodeDurableSessionKey('')).toBeUndefined();
      expect(decodeDurableSessionKey('not valid base64url!')).toBeUndefined();
      expect(decodeDurableSessionKey(Buffer.from('   ', 'utf8').toString('base64url'))).toBeUndefined();
      expect(
        decodeDurableSessionKey(Buffer.from(' leading-space', 'utf8').toString('base64url')),
      ).toBeUndefined();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('exports terminal workflow stages, binary discovery, and Herdr integration parsing', async () => {
    expect(TERMINAL_TASK_STAGES).toEqual(['merged', 'abandoned', 'reverted']);
    expect(isActiveChangeStage('coding')).toBe(true);
    expect(isActiveChangeStage('blocked')).toBe(true);
    expect(isActiveChangeStage('merged')).toBe(false);
    expect(isActiveChangeStage('abandoned')).toBe(false);
    expect(isActiveChangeStage('reverted')).toBe(false);

    expect(HERDR_INTEGRATION_TARGETS).toEqual({
      claude: 'claude',
      codex: 'codex',
      pi: 'pi',
      agy: 'antigravity-cli',
    });
    const parsed = parseHerdrIntegrationStatus(
      'claude: installed (hooks ok)\nantigravity-cli: not installed\npi: outdated (v0.1)\n',
    );
    expect(parsed.get('claude')).toBe('installed');
    expect(parsed.get('antigravity-cli')).toBe('not_installed');
    expect(parsed.get('pi')).toBe('outdated');

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-primitives-bin-'));
    try {
      const cargoBin = path.join(root, '.cargo', 'bin');
      await fs.mkdir(cargoBin, { recursive: true });
      const hcPath = path.join(cargoBin, 'hc');
      await fs.writeFile(hcPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

      expect(isExecutableFileSync(hcPath)).toBe(true);
      expect(isExecutableFileSync(cargoBin)).toBe(false);
      expect(resolveExecutableOnPath('hc', { PATH: cargoBin })).toBe(hcPath);

      // Resolves `hc` via `env.HOME/.cargo/bin` fallback
      expect(resolveHerdrBinary(undefined, { PATH: '/nonexistent', HOME: root })).toBe(hcPath);
      expect(
        resolveHerdrBinary(undefined, { PATH: '/nonexistent', HOME: root }, { throwIfNotFound: true }),
      ).toBe(hcPath);
      expect(resolveHerdrBinary(null, { PATH: cargoBin, HOME: root })).toBeUndefined();
      expect(
        resolveHerdrBinary(undefined, { PATH: '/nonexistent', HOME: path.join(root, 'empty-home') }),
      ).toBeUndefined();
      expect(() =>
        resolveHerdrBinary(
          undefined,
          { PATH: '/nonexistent', HOME: path.join(root, 'empty-home') },
          { throwIfNotFound: true },
        ),
      ).toThrow(PathSecurityError);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('exposes pure turn-events helpers, feishu barrel, buildMergedDeliveryCard, and hydrateThreadCard', () => {
    const target = {};
    const observer = () => {};
    attachTurnEventObserver(target, observer);
    expect(extractTurnEventObserver(target)).toBe(observer);
    expect(feishu.cards.TURN_EVENT_OBSERVER_SYMBOL).toBe(TURN_EVENT_OBSERVER_SYMBOL);
    expect(feishu.cards.formatDuration(1500)).toBe(formatDuration(1500));
    expect(
      normalizeDisplayPaths('Read /work/repo/src/a.ts', { repoPath: '/work/repo' }),
    ).toBe('Read ./src/a.ts');
    expect(stripRawDiffWalls('Hello\n```diff\ndiff --git a/x b/x\n```\n')).toContain('Hello');
    expect(
      formatToolBlock({
        toolName: 'edit',
        arguments: { path: '/work/repo/a.ts', oldText: 'a', newText: 'b' },
        status: 'done',
        outputText: 'Updated <tag>',
        pathRoots: { repoPath: '/work/repo' },
      }).detailMarkdown,
    ).toContain('Updated &lt;tag&gt;');

    const mergedCard = buildMergedDeliveryCard({
      slug: 'refactor-modular-architecture',
      title: 'Refactor Modular Architecture',
      targetBranch: 'main',
      codeCommitSha: 'abcdef1234567',
      requesterLabel: 'Alice',
      specDocUrl: 'https://feishu.cn/docx/doxcn123',
    });
    expect(mergedCard.schema).toBe('2.0');
    expect(feishu.cards.buildMergedDeliveryCard).toBe(buildMergedDeliveryCard);
    expect(typeof feishu.resolveFeishuWebOrigin).toBe('function');

    const controller = new ApprovalCardsController({
      client: {} as FeishuSdkClient,
      approvalSessionId: 'sess_1',
      projectId: 'proj',
      taskSlug: 'refactor-modular-architecture',
      phase: 'plan',
      revisionRound: 1,
      getMaintainers: () => [{ openId: 'ou_1', name: 'Maintainer' }],
    });
    controller.hydrateThreadCard(
      {
        cardId: 'card_hydrated_1',
        messageId: 'om_msg_1',
        replyToMessageId: 'om_root_1',
        phase: 'plan',
        revisionRound: 1,
        sequence: 42,
      },
      ['dec_1'],
    );
    expect(controller.getThreadCard()).toEqual({
      cardId: 'card_hydrated_1',
      messageId: 'om_msg_1',
      replyToMessageId: 'om_root_1',
      phase: 'plan',
      revisionRound: 1,
      sequence: 42,
    });
    expect(controller.getCheckedDecisions()).toEqual(['dec_1']);
  });
});
