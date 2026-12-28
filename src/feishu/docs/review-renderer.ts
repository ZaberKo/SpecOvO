export {
  clearExistingDocumentChildren,
  replaceDocumentDescendants,
  type ReplaceDocumentDescendantsParams,
} from "./docx-client.js";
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
} from "./screenshot-upload.js";
