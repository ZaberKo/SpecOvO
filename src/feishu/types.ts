import type * as Lark from "@larksuiteoapi/node-sdk";
import type { SpecovoPaths } from "../storage/paths.js";
import type { ProjectConfig } from "../storage/schemas.js";

/**
 * Per-project governance and participation roles derived 1:1 from the bound Feishu group.
 * - Maintainer = Feishu Group Owner (`owner_id`) union Group Admins (`chat_managers` / `user_manager_id_list`).
 * - Member = All other human members of the bound Feishu group.
 */
export type ProjectRole = "Maintainer" | "Member";

/**
 * Independent pre-approval auditor risk classification tiers.
 */
export type RiskTier = "green" | "yellow" | "red";

/**
 * Deterministic Maintainer-verified workflow gates.
 */
export type GateKind = "gate_1" | "gate_2";

/**
 * Canonical Tier-3 task lifecycle stages aligned with `storage/config-and-state.md`.
 */
export type ChangeLifecycleStage =
  | "initializing"
  | "intake"
  | "plan_review"
  | "coding"
  | "verifying"
  | "outcome_review"
  | "merging"
  | "merged"
  | "abandoned"
  | "reverted"
  | "blocked";

/**
 * Canonical 5-verb Spec-as-Source workflow stage names accepted by `specovo-bot stage`.
 */
export type WorkflowStageVerb = "grill" | "plan" | "apply" | "verify" | "sync";

/**
 * Supported Feishu Open Platform domains.
 */
export type FeishuDomainKind = "feishu" | "lark";

/**
 * Resolves the canonical web origin for Feishu/Lark Cloud Docs links:
 * 1. Explicit enterprise tenant domain (`project.feishuDomain`, e.g. `https://acme.feishu.cn`),
 * 2. International Lark (`project.domain === "lark"` -> `https://larksuite.com`),
 * 3. Default Feishu (`https://feishu.cn`).
 */
export function resolveFeishuWebOrigin(
  project?: { domain?: FeishuDomainKind; feishuDomain?: string } | null,
): string {
  const explicit = project?.feishuDomain?.trim();
  if (explicit) {
    const withScheme = /^https?:\/\//i.test(explicit) ? explicit : `https://${explicit}`;
    try {
      const parsed = new URL(withScheme);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed.origin;
      }
    } catch {
      // Fall through to domain default on malformed value.
    }
  }
  return project?.domain === "lark" ? "https://larksuite.com" : "https://feishu.cn";
}

/**
 * Resolves the canonical active Review Cloud Doc token for a workflow across
 * Approval Card, Workflow Card (`ThreadProgressCard`), Project Workflows Dashboard Card,
 * Project Board Cloud Doc, and `specovo-bot status` — prioritizing `planDocToken` /
 * `acceptanceDocToken` ahead of legacy `gate1DocToken` / `gate2DocToken` / `reviewDocToken`
 * and honoring phase rewinds (`plan_review`, or post-rewind stages where `reviewDocToken`
 * matches `planDocToken`).
 */
export function resolveActiveReviewDocToken(task: {
  readonly stage?: string;
  readonly planDocToken?: string;
  readonly acceptanceDocToken?: string;
  readonly gate1DocToken?: string;
  readonly gate2DocToken?: string;
  readonly reviewDocToken?: string;
}): string | undefined {
  const plan = task.planDocToken?.trim();
  const accept = task.acceptanceDocToken?.trim();
  const gate1 = task.gate1DocToken?.trim();
  const gate2 = task.gate2DocToken?.trim();
  const generic = task.reviewDocToken?.trim();

  const preferPlanFirst =
    task.stage === "plan_review" ||
    task.stage === "intake" ||
    task.stage === "initializing" ||
    (Boolean(generic) &&
      (generic === plan || generic === gate1) &&
      generic !== accept &&
      generic !== gate2 &&
      task.stage !== "outcome_review" &&
      task.stage !== "merging" &&
      task.stage !== "merged" &&
      task.stage !== "reverted");

  const ordered = preferPlanFirst
    ? [plan, gate1, accept, gate2, generic]
    : [accept, gate2, plan, gate1, generic];

  for (const candidate of ordered) {
    if (candidate) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Global Feishu Bot configuration aligned with `~/.specovo/feishu.jsonc`.
 * Raw `appSecret` is NEVER stored here; only `appSecretEnvVar` is persisted.
 */
export interface FeishuBotConfig {
  appId: string;
  appSecretEnvVar?: string;
  botOpenId?: string;
  domain?: FeishuDomainKind;
  feishuDomain?: string;
  reposDir?: string;
  gitGraphAddonComponentTypeId?: string;
  globalAdmins: string[];
}

/**
 * Tier-2 project Feishu binding aligned 1:1 with `ProjectConfig` (`projects/<project>/project.jsonc`).
 */
export type FeishuProjectBinding = ProjectConfig;

/**
 * Synchronized group role snapshot derived from Feishu IM Chat APIs.
 */
export interface ProjectRoleRoster {
  ownerId: string;
  chatManagers: string[];
  maintainers: string[];
  members: string[];
}

/**
 * Decoupled local storage adapter used by the single global Feishu Bot gateway and role sync.
 */
export interface FeishuProjectStoreAdapter {
  readonly homeDir?: string;
  readonly paths?: SpecovoPaths;
  readFeishuConfig(): FeishuBotConfig | Promise<FeishuBotConfig>;
  writeFeishuConfig?(config: FeishuBotConfig): FeishuBotConfig | Promise<FeishuBotConfig>;
  getEffectiveEnv?(): NodeJS.ProcessEnv;
  getProject(projectId: string): FeishuProjectBinding | undefined | Promise<FeishuProjectBinding | undefined>;
  findProjectByChatId?(chatId: string): FeishuProjectBinding | undefined | Promise<FeishuProjectBinding | undefined>;
  listProjects(): FeishuProjectBinding[] | Promise<FeishuProjectBinding[]>;
  writeProjectConfig?(project: FeishuProjectBinding): FeishuProjectBinding | Promise<FeishuProjectBinding>;
  hasPersistedThread?(
    query:
      | { readonly scope: "project"; readonly projectId: string; readonly threadId: string }
      | { readonly scope: "unbound"; readonly chatId: string; readonly threadId: string },
  ): boolean;
  updateProjectRoles(
    projectId: string,
    roles: { readonly maintainers: readonly string[]; readonly members: readonly string[] },
  ): unknown | Promise<unknown>;
}

/**
 * Feishu attachment resource source type (`im.v1.messageResource.get` `params.type`).
 */
export type FeishuAttachmentSourceType = "image" | "file";

/**
 * Validated Feishu attachment reference extracted from `image`, `file`, or `post` payloads.
 */
export interface ParsedFeishuAttachmentRef {
  readonly sourceType: FeishuAttachmentSourceType;
  readonly resourceKey: string;
  readonly originalName?: string;
}

/**
 * Ordered text/attachment segment parsed from a Feishu message payload.
 */
export type ParsedFeishuSegment =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "attachment";
      readonly sourceType: FeishuAttachmentSourceType;
      readonly resourceKey: string;
      readonly originalName?: string;
    };

/**
 * Routed sub-thread Orchestrator turn payload emitted by the Feishu router.
 */
export interface RoutedOrchestratorTurn {
  projectId: string;
  chatId: string;
  threadId: string;
  /** Raw Feishu `thread_id` (`omt_xxx`) when provided on the incoming event. */
  feishuThreadId?: string;
  rootMessageId: string;
  /** Raw Feishu `parent_id` when the incoming message replies to or quotes another message. */
  parentMessageId?: string;
  messageId: string;
  /** Raw Feishu `message_type` (`text`, `post`, `image`, `file`, etc.). */
  messageType?: string;
  /** Raw Feishu JSON `content` string for downstream multimodal assembly. */
  rawContent?: string;
  /** Authoritative Feishu server timestamp in milliseconds when available. */
  createTimeMs?: number;
  senderId: string;
  senderName?: string;
  senderRole: ProjectRole;
  isBotMention: boolean;
  isInitialization?: boolean;
  isNewThread?: boolean;
  text: string;
  rawText: string;
  /** Ordered interleaved text and attachment segments parsed from the incoming message. */
  segments?: readonly ParsedFeishuSegment[];
  /** True when the incoming message contains at least one validated image or file attachment. */
  hasAttachments?: boolean;
  timestamp: string;
}

/**
 * Natural-language turn received in an unbound Feishu group from a `globalAdmin`.
 */
export interface UnboundGroupTurn {
  chatId: string;
  threadId: string;
  rootMessageId: string;
  messageId: string;
  eventId?: string;
  senderId: string;
  senderName?: string;
  isBotMention: boolean;
  text: string;
  rawText: string;
  timestamp: string;
}

/**
 * Result of routing an incoming Feishu group message.
 */
export type MessageRouteOutcome =
  | { kind: "ignored_duplicate"; messageId: string }
  | { kind: "ignored_self_or_bot"; messageId: string }
  | { kind: "ignored_unbound_chat"; messageId: string; chatId: string }
  | { kind: "routed_dm"; messageId: string; chatId: string; senderId: string }
  | {
      kind: "denied_unbound_non_admin";
      messageId: string;
      chatId: string;
      senderId: string;
      replyMessageId?: string;
    }
  | {
      kind: "routed_unbound_group";
      turn: UnboundGroupTurn;
    }
  | {
      kind: "prompted_unbound_repo_path";
      messageId: string;
      chatId: string;
      senderId: string;
      reason: string;
      replyMessageId?: string;
    }
  | {
      kind: "registered_new_project";
      messageId: string;
      chatId: string;
      projectId: string;
      turn: RoutedOrchestratorTurn;
    }
  | { kind: "logged_main_group_chatter"; messageId: string }
  | { kind: "ignored_unsupported_or_empty"; messageId: string }
  | { kind: "blocked_pre_init_member"; messageId: string; threadId: string; replyMessageId?: string }
  | { kind: "ignored_non_member"; messageId: string; senderId: string }
  | { kind: "routed_to_orchestrator"; turn: RoutedOrchestratorTurn };

/**
 * Raw Feishu `im.message.receive_v1` event payload subset used by the gateway router.
 */
export interface FeishuIncomingMessageEvent {
  event_id?: string;
  sender: {
    sender_id?: {
      open_id?: string;
      user_id?: string;
      union_id?: string;
    };
    sender_type?: string;
    tenant_key?: string;
  };
  message: {
    message_id: string;
    root_id?: string;
    parent_id?: string;
    thread_id?: string;
    create_time?: string;
    chat_id: string;
    chat_type?: string;
    message_type: string;
    content: string;
    mentions?: Array<{
      key?: string;
      id?: {
        open_id?: string;
        user_id?: string;
        union_id?: string;
      };
      name?: string;
      tenant_key?: string;
    }>;
  };
}

/**
 * Raw Feishu `card.action.trigger` callback event payload.
 */
export interface FeishuCardActionTriggerEvent {
  event_id?: string;
  token?: string;
  operator?: {
    open_id?: string;
    user_id?: string;
    union_id?: string;
    name?: string;
  };
  action?: {
    tag?: string;
    value?: Record<string, unknown>;
    name?: string;
    form_value?: Record<string, unknown>;
    input_value?: string;
    checked?: boolean;
    option?: string;
    options?: string[];
  };
  context?: {
    open_message_id?: string;
    open_chat_id?: string;
    url?: string;
  };
}

/**
 * Standard Feishu CardKit callback response payload (toast and/or in-place card replacement).
 */
export interface FeishuCardActionResponse {
  toast?: {
    type: "info" | "success" | "warning" | "error";
    content: string;
  };
  card?: {
    type: "raw";
    data: CardKitV2Card;
  };
}

// ============================================================================
// CardKit JSON 2.0 Types ("schema": "2.0")
// ============================================================================

export type CardHeaderTemplate =
  | "blue"
  | "wathet"
  | "turquoise"
  | "green"
  | "yellow"
  | "orange"
  | "red"
  | "carmine"
  | "violet"
  | "purple"
  | "indigo"
  | "grey"
  | "default";

export type CardKitV2TagColor =
  | "neutral"
  | "blue"
  | "turquoise"
  | "lime"
  | "orange"
  | "violet"
  | "indigo"
  | "wathet"
  | "green"
  | "yellow"
  | "red"
  | "purple"
  | "carmine";

export interface CardKitV2PlainText {
  tag: "plain_text";
  content: string;
}

export interface CardKitV2TextTag {
  tag: "text_tag";
  element_id?: string;
  text: CardKitV2PlainText;
  color?: CardKitV2TagColor;
}

export interface CardKitV2Markdown {
  tag: "markdown";
  content: string;
  element_id?: string;
  text_size?: "normal" | "notation" | "heading";
  text_align?: "left" | "center" | "right";
}

export interface CardKitV2Hr {
  tag: "hr";
  element_id?: string;
}

export interface CardKitV2ConfirmDialog {
  title: CardKitV2PlainText;
  text: CardKitV2PlainText;
}

export interface CardKitV2CallbackBehavior {
  type: "callback";
  value: Record<string, unknown>;
}

export interface CardKitV2OpenUrlBehavior {
  type: "open_url";
  default_url: string;
}

export type CardKitV2Behavior = CardKitV2CallbackBehavior | CardKitV2OpenUrlBehavior;

export interface CardKitV2Button {
  tag: "button";
  element_id?: string;
  name?: string;
  text: CardKitV2PlainText;
  icon?: CardKitV2StandardIcon;
  type?: "default" | "primary" | "danger" | "text" | "primary_text" | "danger_text";
  size?: "tiny" | "small" | "medium" | "large";
  disabled?: boolean;
  value?: Record<string, unknown>;
  behaviors?: CardKitV2Behavior[];
  confirm?: CardKitV2ConfirmDialog;
  form_action_type?: "submit" | "reset";
}

export interface CardKitV2Checker {
  tag: "checker";
  element_id?: string;
  name: string;
  checked: boolean;
  disabled?: boolean;
  text: CardKitV2PlainText;
  overall_checkable?: boolean;
  behaviors?: CardKitV2CallbackBehavior[];
}

export interface CardKitV2Input {
  tag: "input";
  element_id?: string;
  name: string;
  placeholder?: CardKitV2PlainText;
  default_value?: string;
  label?: CardKitV2PlainText;
  required?: boolean;
  disabled?: boolean;
  width?: "default" | "fill";
}

export interface CardKitV2SelectOption {
  text: CardKitV2PlainText;
  value: string;
}

export interface CardKitV2SelectStatic {
  tag: "select_static";
  element_id?: string;
  name?: string;
  placeholder?: CardKitV2PlainText;
  initial_option?: string;
  options: CardKitV2SelectOption[];
  width?: "default" | "fill";
  required?: boolean;
  disabled?: boolean;
  value?: Record<string, unknown>;
  behaviors?: CardKitV2CallbackBehavior[];
}

export interface CardKitV2Column {
  tag: "column";
  width?: "auto" | "weighted";
  weight?: number;
  vertical_align?: "top" | "center" | "bottom";
  horizontal_align?: "left" | "center" | "right";
  vertical_spacing?: "small" | "medium" | "large" | string;
  elements: CardKitV2Element[];
}

export interface CardKitV2ColumnSet {
  tag: "column_set";
  element_id?: string;
  flex_mode?: "none" | "stretch" | "flow" | "bisect" | "trisect";
  background_style?: string;
  horizontal_spacing?: "small" | "default" | "large";
  horizontal_align?: "left" | "center" | "right";
  margin?: string;
  columns: CardKitV2Column[];
}

export interface CardKitV2StandardIcon {
  tag: "standard_icon";
  element_id?: string;
  token: string;
  size?: string;
  color?: string;
}

export interface CardKitV2Img {
  tag: "img";
  element_id?: string;
  img_key: string;
  alt?: CardKitV2PlainText;
  scale_type?: "crop_center" | "crop_top" | "fit_horizontal";
  preview?: boolean;
  corner_radius?: string;
}

export interface CardKitV2InteractiveContainer {
  tag: "interactive_container";
  element_id?: string;
  width?: "fill" | "auto";
  height?: "auto" | string;
  background_style?: string;
  has_border?: boolean;
  border_color?: string;
  corner_radius?: string;
  padding?: string;
  vertical_spacing?: "small" | "medium" | "large" | string;
  horizontal_spacing?: "small" | "medium" | "large" | string;
  direction?: "vertical" | "horizontal";
  behaviors?: CardKitV2Behavior[];
  elements: CardKitV2NonFormElement[];
}

export interface CardKitV2CollapsiblePanel {
  tag: "collapsible_panel";
  element_id?: string;
  expanded: boolean;
  header: {
    title: CardKitV2PlainText | CardKitV2Markdown;
    background_color?: string;
    vertical_align?: "top" | "center" | "bottom";
    icon?: CardKitV2StandardIcon;
    icon_position?: "left" | "right" | "follow_text";
    icon_expanded_angle?: number;
  };
  border?: {
    color?: string;
    corner_radius?: string;
  };
  vertical_spacing?: "small" | "medium" | "large";
  padding?: string;
  /**
   * CRITICAL FEISHU CARD 2.0 CONSTRAINT:
   * `form` MUST NEVER be nested inside `collapsible_panel` at any depth.
   */
  elements: CardKitV2NonFormElement[];
}

export interface CardKitV2Form {
  tag: "form";
  element_id?: string;
  name: string;
  elements: CardKitV2NonFormElement[];
}

export type CardKitV2NonFormElement =
  | CardKitV2Markdown
  | CardKitV2Hr
  | CardKitV2Button
  | CardKitV2Checker
  | CardKitV2Input
  | CardKitV2SelectStatic
  | CardKitV2ColumnSet
  | CardKitV2CollapsiblePanel
  | CardKitV2InteractiveContainer
  | CardKitV2TextTag
  | CardKitV2StandardIcon
  | CardKitV2Img;

export type CardKitV2Element = CardKitV2NonFormElement | CardKitV2Form;

export interface CardKitV2Config {
  width_mode?: "default" | "compact" | "fill";
  update_multi?: true;
  streaming_mode?: boolean;
  summary?: {
    content: string;
  };
  streaming_config?: {
    print_frequency_ms?: { default: number };
    print_step?: { default: number };
  };
}

export interface CardKitV2Header {
  title: CardKitV2PlainText;
  subtitle?: CardKitV2PlainText;
  template?: CardHeaderTemplate;
  text_tag_list?: CardKitV2TextTag[];
  ud_icon?: {
    token: string;
    style?: {
      color?: string;
    };
  };
}

export interface CardKitV2Card {
  schema: "2.0";
  config?: CardKitV2Config;
  header?: CardKitV2Header;
  body: {
    vertical_spacing?: "small" | "medium" | "large";
    elements: CardKitV2Element[];
  };
}

// ============================================================================
// Feishu Cloud Docs (`docx`) & Drive Batch Comments Types
// ============================================================================

export const DocxBlockType = {
  Page: 1,
  Text: 2,
  Heading1: 3,
  Heading2: 4,
  Heading3: 5,
  Heading4: 6,
  Bullet: 12,
  Ordered: 13,
  Code: 14,
  Quote: 15,
  Todo: 17,
  Callout: 19,
  Divider: 22,
  Image: 27,
  AddOns: 40,
} as const;

export type DocxBlockTypeId = (typeof DocxBlockType)[keyof typeof DocxBlockType];

export interface DocxTextElementStyle {
  bold?: boolean;
  italic?: boolean;
  strikethrough?: boolean;
  underline?: boolean;
  inline_code?: boolean;
  link?: {
    url: string;
  };
}

export interface DocxTextElement {
  text_run?: {
    content: string;
    text_element_style?: DocxTextElementStyle;
  };
}

export interface DocxTextStyle {
  folded?: boolean;
  language?: number;
  wrap?: boolean;
  align?: number;
  done?: boolean;
}

export interface DocxTextPayload {
  elements: DocxTextElement[];
  style?: DocxTextStyle;
}

export interface DocxCalloutPayload {
  background_color?: number;
  border_color?: number;
  text_color?: number;
  emoji_id?: string;
}

export interface DocxImagePayload {
  token?: string;
  width?: number;
  height?: number;
}

export interface DocxAddOnsPayload {
  component_id?: string;
  component_type_id: string;
  record?: string;
}

export interface DocxBlockNode {
  block_id: string;
  parent_id?: string;
  block_type: DocxBlockTypeId;
  children?: string[];
  text?: DocxTextPayload;
  heading1?: DocxTextPayload;
  heading2?: DocxTextPayload;
  heading3?: DocxTextPayload;
  heading4?: DocxTextPayload;
  bullet?: DocxTextPayload;
  ordered?: DocxTextPayload;
  code?: DocxTextPayload;
  quote?: DocxTextPayload;
  callout?: DocxCalloutPayload;
  divider?: Record<string, never>;
  image?: DocxImagePayload;
  add_ons?: DocxAddOnsPayload;
}

/**
 * Normalized unresolved inline or whole-document comment extracted during `[ Request Changes ]`.
 */
export interface BatchDocumentComment {
  commentId: string;
  userId?: string;
  isWhole: boolean;
  isSolved: boolean;
  /** Verbatim text highlighted by the Maintainer inside the review Cloud Doc. */
  quote?: string;
  replies: Array<{
    replyId?: string;
    userId?: string;
    text: string;
    createTime?: number;
  }>;
  /** Concatenated chronological feedback across all replies in the comment thread. */
  combinedFeedback: string;
}

/**
 * Minimal subset of `@larksuiteoapi/node-sdk` `Client` used across Feishu modules,
 * enabling strict typing with real `Lark.Client` instances and deterministic test doubles.
 */
export type FeishuSdkClient = Pick<Lark.Client, "im" | "cardkit" | "docx" | "drive" | "request">;
