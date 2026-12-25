export {
  clearExistingDocumentChildren,
  replaceDocumentDescendants,
  type ReplaceDocumentDescendantsParams,
} from "./docx-client.js";
export {
  buildGate1ReviewInputFromChangeFiles,
  mapCommentQuoteToCanonicalFiles,
  type CanonicalSpecFileContent,
  type Gate1ChangeFilesInput,
  type QuoteSourceMatch,
} from "./legacy-gate1-builder.js";
export {
  assertConcreteDecisionHeading,
  buildSinglePageReviewDocBlocks,
  publishSinglePageReviewDoc,
} from "./review-doc-builder.js";
export {
  approvalPhaseToGateKind,
  gateKindToApprovalPhase,
  ReviewSubmissionItemSchema,
  ReviewSubmissionRevisionDeltaSchema,
  ReviewSubmissionSchema,
  ReviewSubmissionScreenshotSchema,
  reviewSubmissionToSinglePageDocInput,
  validateReviewSubmission,
  type ApprovalPhase,
  type BuiltSinglePageReviewDoc,
  type Gate2ScreenshotInput,
  type PendingDocxImageUpload,
  type PostGate1SpecDeltaCalloutEntry,
  type ReviewDecisionItem,
  type ReviewItemTier,
  type ReviewSubmission,
  type ReviewSubmissionItem,
  type ReviewSubmissionRevisionDelta,
  type ReviewSubmissionScreenshot,
  type RevisionDeltaEntry,
  type SinglePageReviewDocInput,
} from "./review-schema.js";
export {
  MAX_SCREENSHOT_BYTES,
  readValidatedScreenshotUpload,
  uploadAndAttachDocxScreenshots,
} from "./screenshot-upload.js";
