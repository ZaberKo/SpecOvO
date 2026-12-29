import type { Config } from "../../../storage/schemas.js";
import {
  normalizeConfigOverrides,
  resolveEffectiveConfigFromLayers,
  type SpecovoStore,
} from "../../../storage/store.js";
import {
  isAuthorizedProjectMaintainer,
  isGlobalAdmin,
} from "../../rbac.js";
import { sanitizeFeishuErrorMessage } from "../../safe-error.js";
import type {
  CardKitV2Card,
  FeishuCardActionResponse,
  FeishuCardActionTriggerEvent,
  FeishuSdkClient,
} from "../../types.js";
import {
  createAndReplyCard,
  createAndSendCard,
  sendEphemeralCard,
  tryDeleteEphemeralCard,
  tryDeleteMessage,
} from "../card-transport.js";
import {
  buildGlobalConfigNext,
  buildProjectOverrideDiff,
  parseOptionalBoolean,
  parseSubmittedAllRolesAndIdleTimeouts,
} from "./form-parser.js";
import {
  createPiAiProviderCatalog,
  type ConfigProviderCatalog,
} from "./provider-catalog.js";
import {
  buildConfigCard,
  CONFIG_CARD_ACTIONS,
  type ConfigCardScope,
  type ConfigCardViewState,
  type ConfigRoleKey,
} from "./view.js";

export const DEFAULT_CONFIG_CLOSE_DELETE_DELAY_MS = 150;

export interface ConfigPanelControllerOptions {
  readonly store: SpecovoStore;
  readonly getClient: (projectId?: string) => FeishuSdkClient;
  readonly catalog?: ConfigProviderCatalog;
  /** Optional override for host `~/.pi/agent/auth.json` path (pass `null` to disable host fallback). */
  readonly piAuthPath?: string | null;
  readonly env?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv);
  /**
   * Delay (ms) after returning the `cfg.close` `card.action.trigger` ACK before deleting the
   * triggering message (`ephemeral/v1/delete` or `im.message.delete`) so Feishu completes the
   * callback RPC before the message vanishes. Default: `150`.
   */
  readonly closeDeleteDelayMs?: number;
  readonly onConfigUpdated?: (info: {
    readonly scope: ConfigCardScope;
    readonly projectId?: string;
    readonly role?: ConfigRoleKey;
  }) => void | Promise<void>;
}

/**
 * Stateful Feishu CardKit 2.0 controller for both **Global Config Card** (Bot DM)
 * and **Project Config Card** (bound-group sub-thread, main-group dismissible card, or DM).
 */
export class ConfigPanelController {
  private readonly store: SpecovoStore;
  private readonly getClient: (projectId?: string) => FeishuSdkClient;
  private readonly catalog: ConfigProviderCatalog;
  private readonly closeDeleteDelayMs: number;
  private readonly onConfigUpdated?: ConfigPanelControllerOptions["onConfigUpdated"];
  private readonly activeEphemeralMessages = new Map<string, string>();
  private readonly ephemeralSlotQueues = new Map<string, Promise<unknown>>();
  private readonly pendingCloseDeletes = new Set<Promise<void>>();
  private readonly pendingCloseTimers = new Set<NodeJS.Timeout>();

  public constructor(options: ConfigPanelControllerOptions) {
    this.store = options.store;
    this.getClient = options.getClient;
    this.catalog =
      options.catalog ??
      createPiAiProviderCatalog({
        specovoAuthPath: options.store.paths.authPath,
        piAuthPath: options.piAuthPath,
        env: options.env ?? (() => options.store.getEffectiveEnv()),
      });
    this.closeDeleteDelayMs = Math.max(
      0,
      options.closeDeleteDelayMs ?? DEFAULT_CONFIG_CLOSE_DELETE_DELAY_MS,
    );
    this.onConfigUpdated = options.onConfigUpdated;
  }

  public async flushPendingCloseDeletes(): Promise<void> {
    if (this.pendingCloseDeletes.size === 0) {
      return;
    }
    for (const timer of this.pendingCloseTimers) {
      timer.ref?.();
    }
    await Promise.all([...this.pendingCloseDeletes]);
  }

  public buildGlobalConfigCard(viewState?: ConfigCardViewState): CardKitV2Card {
    const globalConfig = this.store.readGlobalConfig();
    const effective = resolveEffectiveConfigFromLayers({ globalConfig });
    return buildConfigCard({
      scope: "global",
      globalConfig,
      effective,
      ...(viewState?.showAdvanced !== undefined ? { showAdvanced: viewState.showAdvanced } : {}),
      ...(viewState?.dismissible !== undefined ? { dismissible: viewState.dismissible } : {}),
      ...(viewState?.ephemeral !== undefined ? { ephemeral: viewState.ephemeral } : {}),
      ...(viewState?.readOnly !== undefined ? { readOnly: viewState.readOnly } : {}),
      ...(viewState?.openedByOpenId ? { openedByOpenId: viewState.openedByOpenId } : {}),
      catalog: this.catalog,
    });
  }

  public buildProjectConfigCard(
    projectId: string,
    viewState?: ConfigCardViewState,
  ): CardKitV2Card {
    const project = this.store.readProjectConfig(projectId);
    const globalConfig = this.store.readGlobalConfig();
    const projectOverrideConfig = this.store.readProjectOverrideConfig(projectId);
    const effective = resolveEffectiveConfigFromLayers({
      globalConfig,
      projectOverrideConfig,
    });
    return buildConfigCard({
      scope: "project",
      projectId: project.name,
      ...(project.name ? { projectName: project.name } : {}),
      globalConfig,
      ...(projectOverrideConfig ? { projectOverrideConfig } : {}),
      effective,
      ...(viewState?.showAdvanced !== undefined ? { showAdvanced: viewState.showAdvanced } : {}),
      ...(viewState?.dismissible !== undefined ? { dismissible: viewState.dismissible } : {}),
      ...(viewState?.ephemeral !== undefined ? { ephemeral: viewState.ephemeral } : {}),
      ...(viewState?.readOnly !== undefined ? { readOnly: viewState.readOnly } : {}),
      ...(viewState?.openedByOpenId ? { openedByOpenId: viewState.openedByOpenId } : {}),
      catalog: this.catalog,
    });
  }

  public isReadOnlyForOperator(
    scope: ConfigCardScope,
    projectId: string | undefined,
    operatorId: string | undefined,
  ): boolean {
    const cleanOperator = operatorId?.trim();
    if (!cleanOperator) {
      return false;
    }
    return Boolean(this.verifyMutationAuthority(scope, projectId, cleanOperator));
  }

  public async sendGlobalConfigCardDm(
    recipientOpenId: string,
  ): Promise<
    | { ok: true; cardId: string; messageId: string }
    | { ok: false; reason: string }
  > {
    const cleanId = recipientOpenId.trim();
    if (!this.checkGlobalAdmin(cleanId)) {
      return {
        ok: false,
        reason: "Permission denied: Only Global Admins may access Global Config.",
      };
    }
    const card = this.buildGlobalConfigCard();
    const client = this.getClient();
    const sent = await createAndSendCard({
      client,
      receiveIdType: "open_id",
      receiveId: cleanId,
      card,
      cardLabel: "Config Card",
    });
    return { ok: true, cardId: sent.cardId, messageId: sent.messageId };
  }

  public async sendProjectConfigCardDm(
    projectId: string,
    recipientOpenId: string,
  ): Promise<{ cardId: string; messageId: string }> {
    const cleanId = recipientOpenId.trim();
    const readOnly = this.isReadOnlyForOperator("project", projectId, cleanId);
    const card = this.buildProjectConfigCard(projectId, {
      ...(readOnly ? { readOnly: true } : {}),
    });
    const client = this.getClient(projectId);
    const sent = await createAndSendCard({
      client,
      receiveIdType: "open_id",
      receiveId: cleanId,
      card,
      cardLabel: "Config Card",
    });
    return { cardId: sent.cardId, messageId: sent.messageId };
  }

  public async sendProjectConfigCardEphemeralToGroup(
    projectId: string,
    recipientOpenId: string,
  ): Promise<{ cardId: string; messageId: string }> {
    const cleanOpenId = recipientOpenId.trim();
    if (!cleanOpenId) {
      throw new Error("recipientOpenId is required to send an ephemeral Project Config Card.");
    }
    const project = this.store.readProjectConfig(projectId);
    const ephemeralKey = `${project.name}:${cleanOpenId}`;
    const prevQueue = this.ephemeralSlotQueues.get(ephemeralKey) ?? Promise.resolve();
    const run = prevQueue
      .catch(() => undefined)
      .then(async () => {
        const client = this.getClient(projectId);
        const prevMessageId = this.activeEphemeralMessages.get(ephemeralKey);
        if (prevMessageId) {
          this.activeEphemeralMessages.delete(ephemeralKey);
          await tryDeleteEphemeralCard(client, prevMessageId);
        }
        const readOnly = this.isReadOnlyForOperator("project", project.name, cleanOpenId);
        const card = this.buildProjectConfigCard(projectId, {
          dismissible: true,
          ephemeral: true,
          openedByOpenId: cleanOpenId,
          ...(readOnly ? { readOnly: true } : {}),
        });
        const sent = await sendEphemeralCard({
          client,
          chatId: project.chatId,
          openId: cleanOpenId,
          card,
          cardLabel: "Config Card",
        });
        if (sent.messageId) {
          this.activeEphemeralMessages.delete(ephemeralKey);
          this.activeEphemeralMessages.set(ephemeralKey, sent.messageId);
          while (this.activeEphemeralMessages.size > 500) {
            const oldestKey = this.activeEphemeralMessages.keys().next().value;
            if (oldestKey === undefined) {
              break;
            }
            this.activeEphemeralMessages.delete(oldestKey);
          }
        }
        return {
          cardId: sent.messageId || "ephemeral",
          messageId: sent.messageId,
        };
      });
    this.ephemeralSlotQueues.set(ephemeralKey, run);
    void run.finally(() => {
      if (this.ephemeralSlotQueues.get(ephemeralKey) === run) {
        this.ephemeralSlotQueues.delete(ephemeralKey);
      }
    });
    return run;
  }

  public async sendProjectConfigCardToGroup(
    projectId: string,
    replyToMessageId?: string,
    openedByOpenId?: string,
  ): Promise<{ cardId: string; messageId: string }> {
    const project = this.store.readProjectConfig(projectId);
    const trimmedReply = replyToMessageId?.trim();
    const replyAnchor =
      trimmedReply && trimmedReply !== project.dashboardMessageId?.trim()
        ? trimmedReply
        : undefined;
    const cleanOpener = openedByOpenId?.trim() || undefined;
    if (!replyAnchor && cleanOpener) {
      return this.sendProjectConfigCardEphemeralToGroup(projectId, cleanOpener);
    }
    const isDirectMainChat = !replyAnchor;
    const readOnly = this.isReadOnlyForOperator("project", project.name, cleanOpener);
    const card = this.buildProjectConfigCard(projectId, {
      ...(isDirectMainChat ? { dismissible: true } : {}),
      ...(cleanOpener ? { openedByOpenId: cleanOpener } : {}),
      ...(readOnly ? { readOnly: true } : {}),
    });
    const client = this.getClient(projectId);
    if (replyAnchor) {
      const replied = await createAndReplyCard({
        client,
        replyToMessageId: replyAnchor,
        card,
        cardLabel: "Config Card",
      });
      return { cardId: replied.cardId, messageId: replied.messageId };
    }
    const sent = await createAndSendCard({
      client,
      receiveIdType: "chat_id",
      receiveId: project.chatId,
      card,
      cardLabel: "Config Card",
    });
    return { cardId: sent.cardId, messageId: sent.messageId };
  }

  public async sendProjectConfigCardDirectToGroup(
    projectId: string,
    openedByOpenId?: string,
  ): Promise<{ cardId: string; messageId: string }> {
    return this.sendProjectConfigCardToGroup(projectId, undefined, openedByOpenId);
  }

  public async handleCardAction(
    event: FeishuCardActionTriggerEvent,
  ): Promise<FeishuCardActionResponse> {
    const value = event.action?.value ?? {};
    const action = typeof value.action === "string" ? value.action : "";
    const scope: ConfigCardScope = value.scope === "project" ? "project" : "global";
    const projectId =
      typeof value.projectId === "string" && value.projectId.trim().length > 0
        ? value.projectId.trim()
        : undefined;
    const operatorId = event.operator?.open_id?.trim() ?? "";

    if (scope === "project" && !projectId) {
      return {
        toast: { type: "error", content: "Missing projectId on Project Config Card." },
      };
    }

    const showAdvanced = parseOptionalBoolean(value.showAdvanced);
    const dismissible = parseOptionalBoolean(value.dismissible);
    const ephemeral = parseOptionalBoolean(value.ephemeral);
    const openedByOpenId =
      typeof value.openedByOpenId === "string" && value.openedByOpenId.trim().length > 0
        ? value.openedByOpenId.trim()
        : undefined;
    const readOnly = this.isReadOnlyForOperator(
      scope,
      projectId,
      operatorId || openedByOpenId,
    );

    const preservedDismissState: ConfigCardViewState = {
      ...(dismissible ? { dismissible: true } : {}),
      ...(ephemeral ? { ephemeral: true } : {}),
      ...(readOnly ? { readOnly: true } : {}),
      ...(openedByOpenId ? { openedByOpenId } : {}),
    };

    const renderCurrent = (viewState?: ConfigCardViewState): CardKitV2Card => {
      const merged: ConfigCardViewState = {
        ...preservedDismissState,
        ...viewState,
      };
      return scope === "global"
        ? this.buildGlobalConfigCard(merged)
        : this.buildProjectConfigCard(projectId!, merged);
    };

    if (action === CONFIG_CARD_ACTIONS.CLOSE) {
      const closeAuthErr = this.verifyCloseAuthority(
        scope,
        projectId,
        operatorId,
        openedByOpenId,
      );
      if (closeAuthErr) {
        return {
          toast: { type: "error", content: closeAuthErr },
        };
      }
      const targetOpener = openedByOpenId ?? operatorId;
      const ephemeralKey =
        ephemeral && scope === "project" && projectId && targetOpener
          ? `${projectId}:${targetOpener}`
          : undefined;
      const trackedMessageId = ephemeralKey
        ? this.activeEphemeralMessages.get(ephemeralKey)
        : undefined;
      if (ephemeralKey && trackedMessageId) {
        this.activeEphemeralMessages.delete(ephemeralKey);
      }
      const topLevelOpenMessageId =
        typeof (event as { open_message_id?: unknown }).open_message_id === "string"
          ? ((event as { open_message_id: string }).open_message_id.trim() || undefined)
          : undefined;
      const contextOpenMessageId = event.context?.open_message_id?.trim() || undefined;
      const candidateMessageIds = [
        ...new Set(
          [contextOpenMessageId, topLevelOpenMessageId, trackedMessageId].filter(
            (id): id is string => Boolean(id),
          ),
        ),
      ];

      if (candidateMessageIds.length > 0) {
        const client = this.getClient(scope === "project" ? projectId : undefined);
        const deleteTask = new Promise<void>((resolve) => {
          const timer = setTimeout(async () => {
            this.pendingCloseTimers.delete(timer);
            try {
              for (const msgId of candidateMessageIds) {
                if (ephemeral) {
                  await tryDeleteEphemeralCard(client, msgId);
                } else {
                  await tryDeleteMessage(client, msgId);
                }
              }
            } finally {
              resolve();
            }
          }, this.closeDeleteDelayMs);
          this.pendingCloseTimers.add(timer);
          timer.unref?.();
        });
        this.pendingCloseDeletes.add(deleteTask);
        void deleteTask.finally(() => {
          this.pendingCloseDeletes.delete(deleteTask);
        });
      }
      return {
        toast: {
          type: "info",
          content:
            scope === "project"
              ? "Closed Project Config Card."
              : "Closed Global Config Card.",
        },
      };
    }

    if (action === CONFIG_CARD_ACTIONS.TOGGLE_ADVANCED) {
      return {
        card: {
          type: "raw",
          data: renderCurrent({
            showAdvanced: Boolean(showAdvanced),
          }),
        },
      };
    }

    if (action === CONFIG_CARD_ACTIONS.REFRESH) {
      return {
        toast: { type: "info", content: "Refreshed latest settings and available models." },
        card: {
          type: "raw",
          data: renderCurrent(showAdvanced !== undefined ? { showAdvanced } : undefined),
        },
      };
    }

    const authErr = this.verifyMutationAuthority(scope, projectId, operatorId);
    if (authErr) {
      return {
        toast: { type: "error", content: authErr },
      };
    }

    if (action === CONFIG_CARD_ACTIONS.RESET_ALL) {
      return this.handleResetAll(scope, projectId, showAdvanced, renderCurrent);
    }

    if (action === CONFIG_CARD_ACTIONS.SAVE_ALL) {
      return this.handleSaveAll(
        scope,
        projectId,
        event,
        { showAdvanced: Boolean(showAdvanced) },
        renderCurrent,
      );
    }

    return {
      toast: { type: "warning", content: "Unrecognized config card action." },
    };
  }

  private checkGlobalAdmin(operatorId: string): boolean {
    return isGlobalAdmin(() => this.store.readFeishuConfig(), operatorId);
  }

  private verifyCloseAuthority(
    scope: ConfigCardScope,
    projectId: string | undefined,
    operatorId: string,
    openedByOpenId: string | undefined,
  ): string | undefined {
    if (!operatorId) {
      return "Permission denied: missing Feishu operator open_id.";
    }
    if (openedByOpenId && operatorId === openedByOpenId) {
      return undefined;
    }
    if (this.checkGlobalAdmin(operatorId)) {
      return undefined;
    }
    if (scope === "project" && projectId) {
      const project = this.store.getProject(projectId);
      if (isAuthorizedProjectMaintainer(project, operatorId)) {
        return undefined;
      }
      return "Permission denied: Only a Project Maintainer, Global Admin, or the user who opened this card may close it.";
    }
    return "Permission denied: Only a Global Admin or the user who opened this card may close it.";
  }

  private verifyMutationAuthority(
    scope: ConfigCardScope,
    projectId: string | undefined,
    operatorId: string,
  ): string | undefined {
    if (!operatorId) {
      return "Permission denied: missing Feishu operator open_id.";
    }
    if (scope === "global") {
      if (!this.checkGlobalAdmin(operatorId)) {
        return "Permission denied: Only Global Admins may edit Global Config.";
      }
      return undefined;
    }
    const project = this.store.getProject(projectId!);
    if (!project) {
      return `Project "${projectId}" was not found.`;
    }
    const allowed = isAuthorizedProjectMaintainer(project, operatorId, {
      allowGlobalAdminWhenUninitialized: true,
      initialized: project.initialized,
      feishuConfig: () => this.store.readFeishuConfig(),
    });
    if (!allowed) {
      return "Permission denied: Only Project Maintainers may edit Project Config.";
    }
    return undefined;
  }

  private async handleResetAll(
    scope: ConfigCardScope,
    projectId: string | undefined,
    showAdvanced: boolean | undefined,
    renderCurrent: (view?: ConfigCardViewState) => CardKitV2Card,
  ): Promise<FeishuCardActionResponse> {
    try {
      if (scope === "global") {
        this.store.updateGlobalConfig((current) => {
          const next: Config = {
            ...current,
            ...(current.workflow ? { workflow: { ...current.workflow } } : {}),
            ...(current.development ? { development: { ...current.development } } : {}),
          };
          if (next.workflow) {
            delete next.workflow.subagent;
          }
          if (next.development) {
            delete next.development.reviewer;
          }
          return normalizeConfigOverrides(next);
        });
      } else {
        this.store.writeProjectOverrideConfig(projectId!, {});
      }

      await this.onConfigUpdated?.({
        scope,
        ...(projectId ? { projectId } : {}),
      });

      return {
        toast: {
          type: "success",
          content:
            scope === "project"
              ? "Project overrides cleared; all 4 roles now inherit Global Config."
              : "Reset Subagent & Reviewer to inherit Orchestrator & Coder.",
        },
        card: {
          type: "raw",
          data: renderCurrent(showAdvanced !== undefined ? { showAdvanced } : undefined),
        },
      };
    } catch (error) {
      return {
        toast: {
          type: "error",
          content: `Reset failed: ${sanitizeFeishuErrorMessage(error)}`,
        },
      };
    }
  }

  private async handleSaveAll(
    scope: ConfigCardScope,
    projectId: string | undefined,
    event: FeishuCardActionTriggerEvent,
    viewState: { showAdvanced: boolean },
    renderCurrent: (view?: ConfigCardViewState) => CardKitV2Card,
  ): Promise<FeishuCardActionResponse> {
    const formValue = event.action?.form_value;
    const effectiveShowAdvanced =
      viewState.showAdvanced ||
      (formValue !== undefined &&
        ("o_adv" in formValue ||
          "s_adv" in formValue ||
          "c_args" in formValue ||
          "r_args" in formValue ||
          "w_idle" in formValue ||
          "d_idle" in formValue));

    try {
      const globalConfig = this.store.readGlobalConfig();
      const projectOverrideConfig =
        scope === "project"
          ? this.store.readProjectOverrideConfig(projectId!)
          : undefined;
      const effectiveBefore = resolveEffectiveConfigFromLayers({
        globalConfig,
        projectOverrideConfig,
      });

      const parsedSubmission = parseSubmittedAllRolesAndIdleTimeouts({
        formValue,
        globalConfig,
        projectOverrideConfig,
        effectiveBefore,
        showAdvanced: effectiveShowAdvanced,
      });
      if (!parsedSubmission.ok) {
        return { toast: { type: "error", content: parsedSubmission.reason } };
      }

      if (scope === "global") {
        this.store.updateGlobalConfig((current) =>
          buildGlobalConfigNext({
            current,
            globalBefore: globalConfig,
            effectiveBefore,
            submission: parsedSubmission.parsed,
          }),
        );
      } else {
        this.store.writeProjectOverrideConfig(
          projectId!,
          buildProjectOverrideDiff({
            globalConfig,
            projectOverrideConfig,
            effectiveBefore,
            submission: parsedSubmission.parsed,
          }),
        );
      }

      await this.onConfigUpdated?.({
        scope,
        ...(projectId ? { projectId } : {}),
      });

      return {
        toast: {
          type: "success",
          content:
            scope === "project"
              ? "Saved project configuration."
              : "Saved global configuration.",
        },
        card: {
          type: "raw",
          data: renderCurrent({ showAdvanced: effectiveShowAdvanced }),
        },
      };
    } catch (error) {
      return {
        toast: {
          type: "error",
          content: `Validation failed: ${sanitizeFeishuErrorMessage(error)}`,
        },
      };
    }
  }
}
