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

export interface ConfigPanelControllerOptions {
  readonly store: SpecovoStore;
  readonly getClient: (projectId?: string) => FeishuSdkClient;
  readonly catalog?: ConfigProviderCatalog;
  /** Optional override for host `~/.pi/agent/auth.json` path (pass `null` to disable host fallback). */
  readonly piAuthPath?: string | null;
  readonly env?: NodeJS.ProcessEnv;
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
  private readonly onConfigUpdated?: ConfigPanelControllerOptions["onConfigUpdated"];

  public constructor(options: ConfigPanelControllerOptions) {
    this.store = options.store;
    this.getClient = options.getClient;
    this.catalog =
      options.catalog ??
      createPiAiProviderCatalog({
        specovoAuthPath: options.store.paths.authPath,
        piAuthPath: options.piAuthPath,
        env: options.env,
      });
    this.onConfigUpdated = options.onConfigUpdated;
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
      ...(viewState?.openedByOpenId ? { openedByOpenId: viewState.openedByOpenId } : {}),
      catalog: this.catalog,
    });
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
    const card = this.buildProjectConfigCard(projectId);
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
    const isDirectMainChat = !replyAnchor;
    const cleanOpener = openedByOpenId?.trim() || undefined;
    const card = this.buildProjectConfigCard(projectId, {
      ...(isDirectMainChat ? { dismissible: true } : {}),
      ...(isDirectMainChat && cleanOpener ? { openedByOpenId: cleanOpener } : {}),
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
    const openedByOpenId =
      typeof value.openedByOpenId === "string" && value.openedByOpenId.trim().length > 0
        ? value.openedByOpenId.trim()
        : undefined;

    const preservedDismissState: ConfigCardViewState = {
      ...(dismissible ? { dismissible: true } : {}),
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
      const openMessageId = event.context?.open_message_id?.trim();
      if (openMessageId) {
        await tryDeleteMessage(
          this.getClient(scope === "project" ? projectId : undefined),
          openMessageId,
        );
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
          content: "Saved all 4 roles.",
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
