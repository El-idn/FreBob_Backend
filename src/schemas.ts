/** Re-export wire contract (single import path for existing server modules). */
export {
  languageSchema,
  captureSourceSchema,
  paymentStatusSchema,
  orderStatusSchema,
  paymentMethodSchema,
  extractedFieldsSchema,
  extractRequestSchema,
  approveRequestSchema,
  rejectRequestSchema,
  ttsRequestSchema,
  sttRequestSchema,
  type ExtractedFields,
  type ExtractRequest,
  type ApproveRequest,
  type TtsRequest,
  type SttRequest,
} from './contract/wire.js';
