import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  MeetingAdoptionCommitRequest,
  MeetingAdoptionCommitResult,
  MeetingAdoptionMode,
  MeetingAdoptionPreview,
  MeetingAdoptionPreviewRequest,
  MeetingCreateRequest,
  MeetingFormat,
  MeetingLabelsResult,
  MeetingPartAck,
  MeetingPreflight,
  MeetingRecording,
  MeetingState,
  MeetingStatus,
  MeetingTranscript,
  MeetingTranscriptSegment,
  MeetingTranscribeRequest,
  WikiClient,
} from "../contracts/wiki";
import { isMeetingAdoptionCommitResult, isMeetingAdoptionPreview } from "../contracts/wiki.ts";

const BACKEND_MAX_PART_BYTES = 1024 * 1024;
const BACKEND_MAX_TOTAL_BYTES = 40 * 1024 * 1024;
const BACKEND_MAX_DURATION_MS = 120 * 60 * 1000;
const BACKEND_MAX_PARTS = 8192;
const POLL_INITIAL_MS = 200;
const POLL_MAX_MS = 2000;
const UPLOAD_ATTEMPTS = 3;

const RECORDER_MIMES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/ogg",
  "audio/mp4",
];
const AUDIO_FORMATS: Record<string, MeetingFormat> = {
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/mp4": "mp4",
  "audio/wav": "wav",
};
const EXTENSION_FORMATS: Record<string, MeetingFormat> = {
  webm: "webm",
  ogg: "ogg",
  mp4: "mp4",
  wav: "wav",
};

const RECORDING_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface MeetingRecordingProps {
  api: WikiClient;
  noteId: string | null;
  workspaceId: string | null;
  disabled: boolean;
  disabledReason?: string;
  refreshToken: number;
  contextEpoch: number;
  invalidationToken: number;
  navigationPending: boolean;
  preflight: MeetingPreflight | null;
  preflightStatus: "idle" | "loading" | "ready" | "blocked" | "error";
  preflightCode?: string;
  principalId: string | null;
  accessDenied: boolean;
  editorRevision: number | null;
  editorDirty: boolean;
  editorComposing: boolean;
  onMeetingAdopted?: (
    result: MeetingAdoptionCommitResult,
  ) => Promise<MeetingAdoptionRefreshOutcome> | MeetingAdoptionRefreshOutcome | void;
}

type LocalPhase =
  | "idle"
  | "requesting"
  | "recording"
  | "uploading"
  | "finalizing"
  | "sealed"
  | "transcribing"
  | "queued"
  | "processing"
  | "ready"
  | "failed"
  | "cancelled"
  | "expired"
  | "outcome_unknown"
  | "recovering"
  | "upload_error";

const ERROR_KEYS: Record<string, string> = {
  meeting_configuration_invalid: "meeting.configInvalid",
  meeting_api_key_invalid: "meeting.keyInvalid",
  meeting_api_key_required: "meeting.keyRequired",
  meetings_disabled: "meeting.deploymentDisabledEditor",
  meetings_unconfigured: "meeting.unconfigured",
  meeting_request_invalid: "meeting.requestInvalid",
  meeting_format_invalid: "meeting.formatInvalid",
  meeting_consent_required: "meeting.consentRequired",
  meeting_provider_consent_required: "meeting.providerConsentRequired",
  meeting_part_invalid: "meeting.partInvalid",
  meeting_part_too_large: "meeting.partTooLarge",
  meeting_too_large: "meeting.tooLarge",
  meeting_duration_invalid: "meeting.durationInvalid",
  meeting_duration_too_long: "meeting.durationTooLong",
  meeting_duration_unverified: "meeting.durationUnverified",
  meeting_timeout: "meeting.timeout",
  meeting_not_found: "meeting.notFound",
  meeting_idempotency_conflict: "meeting.idempotencyConflict",
  meeting_not_uploading: "meeting.notUploading",
  meeting_not_sealed: "meeting.notSealed",
  meeting_not_ready: "meeting.notReady",
  meeting_expired: "meeting.expired",
  meeting_audio_deleted: "meeting.audioDeleted",
  meeting_parts_incomplete: "meeting.partsIncomplete",
  meeting_part_conflict: "meeting.partConflict",
  meeting_recording_changed: "meeting.recordingChanged",
  meeting_integrity_failed: "meeting.integrityFailed",
  meeting_manifest_mismatch: "meeting.manifestMismatch",
  meeting_config_changed: "meeting.configChanged",
  meeting_retry_confirmation_required: "meeting.retryConfirmationRequired",
  meeting_revision_conflict: "meeting.revisionConflictError",
  meeting_label_invalid: "meeting.labelInvalidError",
  meeting_draft_expired: "meeting.draftExpired",
  meeting_storage_failed: "meeting.storageFailed",
  collaboration_required: "meeting.collaborationRequired",
  llm_credential_unreadable: "meeting.credentialUnreadable",
  llm_encryption_key_unavailable: "meeting.encryptionKeyUnavailable",
  "Meeting not found or outside permitted scope": "meeting.notFound",
  "Note not found or outside permitted scope": "meeting.noteUnavailable",
};

const STATUS_ERROR_KEYS: Record<string, string> = {
  configuration_changed: "meeting.configChanged",
  consent_changed: "meeting.cancelledMessage",
  access_denied: "meeting.permissionDenied",
  audio_expired: "meeting.expiredMessage",
  audio_deleted: "meeting.audioDeleted",
  integrity_failed: "meeting.integrityFailed",
  provider_rejected: "meeting.providerFailed",
  provider_redirect: "meeting.providerFailed",
  provider_timeout: "meeting.timeout",
  provider_unavailable: "meeting.providerFailed",
  response_invalid: "meeting.responseInvalid",
  endpoint_blocked: "meeting.endpointBlocked",
  credential_unreadable: "meeting.credentialUnreadable",
  delivery_unknown: "meeting.outcomeUnknownWarning",
};

class StoppedError extends Error {}
class UncertainError extends Error {}

type AdoptionFailure = {
  kind: "uncertain" | "disabled" | "expired" | "denied" | "stale" | "blocked" | "failed";
  code: string;
  messageKey: string;
  clear?: boolean;
  unavailable?: boolean;
  expired?: boolean;
  close?: boolean;
  refreshStatus?: boolean;
  loss?: "access" | "missing" | "expired";
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function apiStatus(err: unknown): number {
  return err && typeof err === "object" && "status" in err
    ? Number((err as { status?: unknown }).status) || 0
    : 0;
}

function apiDetail(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return "";
}

function apiCode(err: unknown): string {
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return "";
}

function noteRevisionFor(raw: unknown, noteId: string, workspaceId: string): number | null {
  if (!isRecord(raw) || raw.id !== noteId) return null;
  if (raw.workspace_id !== undefined && raw.workspace_id !== workspaceId) return null;
  if (typeof raw.rev !== "number" || !Number.isSafeInteger(raw.rev) || raw.rev < 1) return null;
  return raw.rev;
}

function adoptionTitleValue(value: string): string {
  return value.trim().normalize("NFC");
}

function adoptionTitleInvalid(value: string): boolean {
  const title = adoptionTitleValue(value);
  return (
    title.length < 1 ||
    Array.from(title).length > 180 ||
    title.startsWith(".") ||
    /[/\\]/.test(title) ||
    title.includes("[[") ||
    title.includes("]]") ||
    /[\u0000-\u001f\u007f]/.test(title)
  );
}

function adoptionCommitResultMatches(
  result: MeetingAdoptionCommitResult,
  preview: MeetingAdoptionPreview,
): boolean {
  if (
    result.mode !== preview.mode ||
    result.workspace_id !== preview.workspace_id ||
    result.recording_id !== preview.recording_id ||
    result.recording_revision !== preview.recording_revision + 1 ||
    result.title !== preview.title ||
    result.rendered_sha256 !== preview.rendered_sha256 ||
    result.proposal_digest !== preview.proposal_digest
  ) {
    return false;
  }
  if (preview.mode === "append") {
    return (
      preview.expected_note_revision !== null &&
      result.note_id === preview.target_note_id &&
      result.revision === preview.expected_note_revision + 1
    );
  }
  return result.revision === 1;
}

type MeetingAdoptionRefreshOutcome =
  "refreshed" | "reconcile" | "partial" | "loss-access" | "loss-missing" | "loss-expired";

const ADOPTION_UNCERTAIN_PREFIX = "meeting-adoption-uncertain:";
const ADOPTION_UNCERTAIN_VERSION = 1;
let meetingAdoptionTeardownEpoch = 0;

type AdoptionUncertainMarker = {
  mode: MeetingAdoptionMode;
  code: string;
};

function adoptionUncertainStorageKey(
  workspaceId: string,
  noteId: string,
  recordingId: string,
  mode: MeetingAdoptionMode,
) {
  return `${ADOPTION_UNCERTAIN_PREFIX}${encodeURIComponent(workspaceId)}:${encodeURIComponent(noteId)}:${encodeURIComponent(recordingId)}:${mode}`;
}

function writeAdoptionUncertainMarker(
  workspaceId: string,
  noteId: string,
  recordingId: string,
  mode: MeetingAdoptionMode,
  code: string,
) {
  try {
    sessionStorage.setItem(
      adoptionUncertainStorageKey(workspaceId, noteId, recordingId, mode),
      JSON.stringify({ v: ADOPTION_UNCERTAIN_VERSION, mode, code }),
    );
  } catch {}
}

function readAdoptionUncertainMarker(
  workspaceId: string,
  noteId: string,
  recordingId: string,
): AdoptionUncertainMarker | null {
  for (const mode of ["append", "create"] as const) {
    const key = adoptionUncertainStorageKey(workspaceId, noteId, recordingId, mode);
    try {
      const raw = sessionStorage.getItem(key);
      if (!raw) continue;
      const parsed: unknown = JSON.parse(raw);
      if (
        isRecord(parsed) &&
        parsed.v === ADOPTION_UNCERTAIN_VERSION &&
        parsed.mode === mode &&
        typeof parsed.code === "string" &&
        parsed.code.length > 0 &&
        parsed.code.length <= 64
      ) {
        return { mode, code: parsed.code };
      }
      sessionStorage.removeItem(key);
    } catch {
      try {
        sessionStorage.removeItem(key);
      } catch {}
    }
  }
  return null;
}

function clearAdoptionUncertainMarker(workspaceId: string, noteId: string, recordingId: string) {
  try {
    sessionStorage.removeItem(
      adoptionUncertainStorageKey(workspaceId, noteId, recordingId, "append"),
    );
    sessionStorage.removeItem(
      adoptionUncertainStorageKey(workspaceId, noteId, recordingId, "create"),
    );
  } catch {}
}

export function clearMeetingAdoptionUncertainty() {
  meetingAdoptionTeardownEpoch += 1;
  try {
    const keys: string[] = [];
    for (let index = 0; index < sessionStorage.length; index += 1) {
      const key = sessionStorage.key(index);
      if (key?.startsWith(ADOPTION_UNCERTAIN_PREFIX)) keys.push(key);
    }
    for (const key of keys) sessionStorage.removeItem(key);
  } catch {}
}

function adoptionUncertainMessageKey(mode: MeetingAdoptionMode): string {
  return mode === "create" ? "meeting.adoptUncertainCreate" : "meeting.adoptUncertain";
}

function adoptionUncertainRecheckKey(mode: MeetingAdoptionMode): string {
  return mode === "create"
    ? "meeting.adoptUncertainRecheckCreate"
    : "meeting.adoptUncertainRecheck";
}

function adoptionPreviewContradictory(preview: MeetingAdoptionPreview): boolean {
  return Boolean(
    preview.public_read ||
      preview.collaborative ||
      preview.has_share_links ||
      preview.has_direct_shares ||
      !preview.restricted,
  );
}

function isAbortError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === "object" &&
      "name" in err &&
      (err as { name?: unknown }).name === "AbortError",
  );
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function normalizeTranscript(value: unknown): MeetingTranscript | null {
  if (!isRecord(value)) return null;
  if (!Array.isArray(value.segments)) return null;
  const segments: MeetingTranscriptSegment[] = [];
  for (const item of value.segments) {
    if (!isRecord(item)) return null;
    if (
      typeof item.speaker_id !== "string" ||
      !finiteNumber(item.start_ms) ||
      !finiteNumber(item.end_ms) ||
      item.start_ms < 0 ||
      item.end_ms < item.start_ms ||
      typeof item.text !== "string"
    ) {
      return null;
    }
    segments.push({
      speaker_id: item.speaker_id,
      start_ms: item.start_ms,
      end_ms: item.end_ms,
      text: item.text,
    });
  }
  const labels: Record<string, string> = {};
  if (
    !isRecord(value.speaker_labels) ||
    typeof value.draft_expires_at !== "string" ||
    !Number.isFinite(Date.parse(value.draft_expires_at))
  )
    return null;
  for (const [key, entry] of Object.entries(value.speaker_labels)) {
    if (typeof entry !== "string") return null;
    labels[key] = entry;
  }
  return {
    segments,
    speaker_labels: labels,
    draft_expires_at: value.draft_expires_at,
  };
}

function normalizeRecording(value: unknown): MeetingRecording | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.id !== "string" ||
    !RECORDING_ID.test(value.id) ||
    typeof value.workspace_id !== "string" ||
    !value.workspace_id ||
    typeof value.note_id !== "string" ||
    !value.note_id ||
    !finiteNumber(value.consent_version) ||
    value.consent_version < 1 ||
    typeof value.state !== "string" ||
    typeof value.format !== "string" ||
    typeof value.diarize !== "boolean" ||
    !finiteNumber(value.total_bytes) ||
    !finiteNumber(value.duration_ms) ||
    !finiteNumber(value.revision) ||
    !finiteNumber(value.config_version) ||
    !(
      value.manifest_sha256 === null ||
      (typeof value.manifest_sha256 === "string" && /^[0-9a-f]{64}$/.test(value.manifest_sha256))
    ) ||
    ![
      value.total_bytes,
      value.duration_ms,
      value.revision,
      value.config_version,
      value.consent_version,
    ].every(Number.isSafeInteger) ||
    value.revision < 1 ||
    value.config_version < 1 ||
    value.total_bytes < 0 ||
    value.total_bytes > BACKEND_MAX_TOTAL_BYTES ||
    value.duration_ms < 0 ||
    value.duration_ms > BACKEND_MAX_DURATION_MS ||
    (value.state === "uploading" && (value.manifest_sha256 !== null || value.duration_ms !== 0)) ||
    (!["uploading", "cancelled", "expired"].includes(value.state) &&
      (!value.manifest_sha256 || !value.duration_ms || !value.total_bytes)) ||
    typeof value.expires_at !== "string" ||
    !Number.isFinite(Date.parse(value.expires_at)) ||
    typeof value.draft_expires_at !== "string" ||
    !Number.isFinite(Date.parse(value.draft_expires_at)) ||
    !(value.error_code === null || typeof value.error_code === "string") ||
    typeof value.audio_present !== "boolean"
  ) {
    return null;
  }
  const states: MeetingState[] = [
    "uploading",
    "sealed",
    "queued",
    "processing",
    "ready",
    "cancelled",
    "failed",
    "outcome_unknown",
    "expired",
  ];
  if (!states.includes(value.state as MeetingState)) return null;
  const format = value.format as MeetingFormat;
  if (!["webm", "ogg", "mp4", "wav"].includes(format)) return null;
  return {
    id: value.id,
    workspace_id: value.workspace_id,
    note_id: value.note_id,
    state: value.state as MeetingState,
    format,
    diarize: value.diarize,
    total_bytes: value.total_bytes,
    duration_ms: value.duration_ms,
    revision: value.revision,
    config_version: value.config_version,
    consent_version: value.consent_version,
    manifest_sha256: value.manifest_sha256,
    expires_at: value.expires_at,
    draft_expires_at: value.draft_expires_at,
    error_code: value.error_code,
    audio_present: value.audio_present,
  };
}

function normalizeStatus(value: unknown): MeetingStatus | null {
  const base = normalizeRecording(value);
  if (!base || !isRecord(value)) return null;
  const parts = value.acknowledged_parts;
  const ranges = value.acknowledged_ranges;
  if (
    !Array.isArray(parts) ||
    !Array.isArray(ranges) ||
    parts.length > BACKEND_MAX_PARTS ||
    parts.some((part, index) => part !== index) ||
    JSON.stringify(ranges) !== JSON.stringify(parts.length ? [[0, parts.length - 1]] : [])
  )
    return null;
  const transcript = normalizeTranscript(value.transcript);
  if (value.transcript !== null && (!transcript || base.state !== "ready")) return null;
  return {
    ...base,
    acknowledged_parts: parts,
    acknowledged_ranges: ranges,
    transcript,
  };
}

function isPartAck(value: unknown): value is MeetingPartAck {
  return (
    isRecord(value) &&
    Number.isInteger(value.ordinal) &&
    finiteNumber(value.bytes) &&
    typeof value.sha256 === "string" &&
    typeof value.acknowledged === "boolean" &&
    typeof value.duplicate === "boolean"
  );
}

function retryable(err: unknown): boolean {
  if (err instanceof UncertainError) return false;
  const status = apiStatus(err);
  if (status === 0) return true;
  return [408, 425, 429, 500, 502, 503, 504].includes(status);
}

function clampLimit(value: unknown, ceiling: number): number {
  if (!finiteNumber(value) || value <= 0) return ceiling;
  return Math.min(ceiling, Math.max(1, Math.floor(value)));
}

function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const seconds = total % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function normalizeMime(value: string): string {
  const base = value.split(";", 1)[0].trim().toLowerCase();
  return AUDIO_FORMATS[base] ? base : "";
}

function formatFromFile(file: File): MeetingFormat | null {
  const mime = normalizeMime(file.type);
  if (mime) return AUDIO_FORMATS[mime];
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  const lower = file.type.trim().toLowerCase();
  if (lower.includes("webm")) return "webm";
  if (lower.includes("ogg")) return "ogg";
  if (lower.includes("mp4") || lower.includes("m4a")) return "mp4";
  if (lower.includes("wav")) return "wav";
  return EXTENSION_FORMATS[ext] ?? null;
}

function pickRecorderMime(): string {
  if (typeof window === "undefined" || !window.isSecureContext) return "";
  if (
    typeof MediaRecorder === "undefined" ||
    typeof MediaRecorder.isTypeSupported !== "function" ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.getUserMedia !== "function"
  ) {
    return "";
  }
  for (const mime of RECORDER_MIMES) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    } catch {}
  }
  return "";
}

function makeIdempotencyKey(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {}
  const random = Math.random().toString(36).slice(2, 12);
  return `meeting-${Date.now()}-${random}`;
}

function speakerNumber(id: string): string {
  const numeric = Number(id);
  return Number.isFinite(numeric) && numeric >= 0 ? String(numeric + 1) : id;
}

function speakerIdsFor(transcript: MeetingTranscript): string[] {
  const ids = new Set<string>();
  for (const segment of transcript.segments) ids.add(String(segment.speaker_id));
  for (const key of Object.keys(transcript.speaker_labels || {})) ids.add(key);
  return [...ids].sort((a, b) => {
    const na = Number(a);
    const nb = Number(b);
    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
    return a.localeCompare(b);
  });
}

function waitDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      window.clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    }
    if (signal?.aborted) {
      window.clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function MeetingRecording({
  api,
  noteId,
  workspaceId,
  disabled,
  disabledReason,
  refreshToken,
  contextEpoch,
  invalidationToken,
  navigationPending,
  preflight,
  preflightStatus,
  preflightCode,
  principalId,
  accessDenied,
  editorRevision,
  editorDirty,
  editorComposing,
  onMeetingAdopted,
}: MeetingRecordingProps) {
  const { t } = useTranslation();
  const [meetingId, setMeetingId] = useState<string | null>(null);
  const [status, setStatus] = useState<MeetingStatus | null>(null);
  const [phase, setPhase] = useState<LocalPhase>("idle");
  const [elapsedMs, setElapsedMs] = useState(0);
  const [uploadedBytes, setUploadedBytes] = useState(0);
  const [totalBytes, setTotalBytes] = useState(0);
  const [backlogBytes, setBacklogBytes] = useState(0);
  const [backlogParts, setBacklogParts] = useState(0);
  const [consentStep1, setConsentStep1] = useState(false);
  const [diarize, setDiarize] = useState(true);
  const [consentStep2, setConsentStep2] = useState(false);
  const [retryConsent, setRetryConsent] = useState(false);
  const [labelsDraft, setLabelsDraft] = useState<Record<string, string>>({});
  const [labelBusy, setLabelBusy] = useState(false);
  const [labelError, setLabelError] = useState("");
  const [labelSuccess, setLabelSuccess] = useState("");
  const [error, setError] = useState("");
  const [errorCode, setErrorCode] = useState("");
  const [warning, setWarning] = useState("");
  const [notice, setNotice] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [adoptionMode, setAdoptionMode] = useState<MeetingAdoptionMode | null>(null);
  const [adoptionTitle, setAdoptionTitle] = useState(() => t("meeting.newNoteTitle"));
  const [adoptionOpen, setAdoptionOpen] = useState(false);
  const [adoptionPreview, setAdoptionPreview] = useState<MeetingAdoptionPreview | null>(null);
  const [adoptionConfirmed, setAdoptionConfirmed] = useState(false);
  const [adoptionPreviewing, setAdoptionPreviewing] = useState(false);
  const [adoptionCommitting, setAdoptionCommitting] = useState(false);
  const [adoptionError, setAdoptionError] = useState("");
  const [adoptionErrorCode, setAdoptionErrorCode] = useState("");
  const [adoptionUnavailable, setAdoptionUnavailable] = useState(false);
  const [adoptionExpired, setAdoptionExpired] = useState(false);
  const [adoptionUncertain, setAdoptionUncertain] = useState(false);
  const [adoptionUncertainMode, setAdoptionUncertainMode] = useState<MeetingAdoptionMode>("append");
  const [adoptionRefreshWarning, setAdoptionRefreshWarning] = useState("");
  const [adoptionLoss, setAdoptionLoss] = useState<"access" | "missing" | "expired" | null>(null);
  const [adoptionResult, setAdoptionResult] = useState<MeetingAdoptionCommitResult | null>(null);

  const mountedRef = useRef(true);
  const adoptionPreviewRef = useRef<MeetingAdoptionPreview | null>(null);
  const adoptionAbortRef = useRef<AbortController | null>(null);
  const adoptionSeqRef = useRef(0);
  const adoptionTriggerRef = useRef<HTMLButtonElement | null>(null);
  const adoptionSheetRef = useRef<HTMLElement | null>(null);
  const adoptionCommittingRef = useRef(false);
  const adoptionDispatchedCommitRef = useRef<{
    workspaceId: string;
    noteId: string;
    recordingId: string;
    mode: MeetingAdoptionMode;
  } | null>(null);
  const editorAdoptionGuardRef = useRef({
    revision: editorRevision,
    dirty: editorDirty,
    composing: editorComposing,
  });
  const mountTeardownEpochRef = useRef(meetingAdoptionTeardownEpoch);
  const generationRef = useRef(0);
  const phaseRef = useRef<LocalPhase>("idle");
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const timerRef = useRef<number | undefined>(undefined);
  const startedAtRef = useRef(0);
  const finishingRef = useRef(false);
  const capTriggeredRef = useRef("");
  const mimeRef = useRef("audio/webm");
  const meetingIdRef = useRef<string | null>(null);
  const pendingChunksRef = useRef<Blob[]>([]);
  const pendingBytesRef = useRef(0);
  const queueRef = useRef<{ ordinal: number; blob: Blob }[]>([]);
  const nextOrdinalRef = useRef(0);
  const capturedBytesRef = useRef(0);
  const uploadedBytesRef = useRef(0);
  const uploadLoopRef = useRef<Promise<void> | null>(null);
  const uploadFailedRef = useRef(false);
  const pendingFinalizeDurationRef = useRef<number | null>(null);
  const fileBacklogBytesRef = useRef(0);
  const fileBacklogPartsRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const pollAbortRef = useRef<AbortController | null>(null);
  const pollSeqRef = useRef(0);
  const statusRef = useRef<MeetingStatus | null>(null);
  const labelsDraftRef = useRef<Record<string, string>>({});
  const labelDirtyRef = useRef(false);
  const consentBindingRef = useRef("");
  const recoveryMarkRef = useRef("");
  const diarizeTouchedRef = useRef(false);
  const limitsRef = useRef({
    maxPartBytes: BACKEND_MAX_PART_BYTES,
    maxTotalBytes: BACKEND_MAX_TOTAL_BYTES,
    maxDurationMs: BACKEND_MAX_DURATION_MS,
    maxParts: BACKEND_MAX_PARTS,
  });

  const maxPartBytes = clampLimit(
    preflight?.limits?.part_max_bytes ?? preflight?.max_part_bytes,
    BACKEND_MAX_PART_BYTES,
  );
  const maxTotalBytes = clampLimit(
    preflight?.limits?.max_bytes ?? preflight?.max_bytes,
    BACKEND_MAX_TOTAL_BYTES,
  );
  const maxDurationMs = clampLimit(
    preflight?.limits?.max_duration_ms ?? preflight?.max_duration_ms,
    BACKEND_MAX_DURATION_MS,
  );
  const maxParts = clampLimit(
    preflight?.limits?.max_parts ?? preflight?.max_parts,
    BACKEND_MAX_PARTS,
  );
  limitsRef.current = { maxPartBytes, maxTotalBytes, maxDurationMs, maxParts };
  editorAdoptionGuardRef.current = {
    revision: editorRevision,
    dirty: editorDirty,
    composing: editorComposing,
  };

  const maxMinutes = Math.max(1, Math.round(maxDurationMs / 60000));
  const maxMib = Math.max(1, Math.round(maxTotalBytes / (1024 * 1024)));
  const partMib = Math.max(1, Math.round((maxPartBytes / (1024 * 1024)) * 10) / 10);
  const currentKey =
    principalId && workspaceId && noteId
      ? "meeting:" + JSON.stringify([principalId, workspaceId, noteId])
      : "";

  function matchesScope(value: unknown, id: string): boolean {
    return (
      isRecord(value) &&
      value.id === id &&
      value.workspace_id === workspaceId &&
      value.note_id === noteId &&
      (value.recording_id === undefined || value.recording_id === id)
    );
  }

  function scopedStatus(raw: unknown, id: string): MeetingStatus | null {
    if (!matchesScope(raw, id)) return null;
    const next = normalizeStatus(raw);
    const current = statusRef.current;
    if (
      current?.id === id &&
      next &&
      (next.revision < current.revision ||
        next.config_version !== current.config_version ||
        next.format !== current.format ||
        next.diarize !== current.diarize ||
        (current.manifest_sha256 && current.manifest_sha256 !== next.manifest_sha256))
    )
      return null;
    return next;
  }

  function updatePhase(next: LocalPhase) {
    phaseRef.current = next;
    setPhase(next);
  }

  function clearTimers() {
    if (timerRef.current !== undefined) {
      window.clearInterval(timerRef.current);
      timerRef.current = undefined;
    }
  }

  function stopStreamTracks(stream: MediaStream | null = streamRef.current) {
    if (streamRef.current === stream) streamRef.current = null;
    if (!stream) return;
    for (const track of stream.getTracks()) {
      try {
        track.onended = null;
        track.stop();
      } catch {}
    }
  }

  function detachRecorder(recorder: MediaRecorder | null) {
    if (!recorder) return;
    recorder.ondataavailable = null;
    recorder.onstop = null;
    recorder.onerror = null;
  }

  function publishProgress() {
    const total = Math.max(capturedBytesRef.current, statusRef.current?.total_bytes ?? 0);
    let queued = 0;
    for (const item of queueRef.current) queued += item.blob.size;
    const backlog = pendingBytesRef.current + queued + fileBacklogBytesRef.current;
    const parts =
      queueRef.current.length + (pendingBytesRef.current > 0 ? 1 : 0) + fileBacklogPartsRef.current;
    setUploadedBytes(uploadedBytesRef.current);
    setTotalBytes(total);
    setBacklogBytes(backlog);
    setBacklogParts(parts);
  }

  function resetProgress() {
    pendingChunksRef.current = [];
    pendingBytesRef.current = 0;
    queueRef.current = [];
    nextOrdinalRef.current = 0;
    capturedBytesRef.current = 0;
    uploadedBytesRef.current = 0;
    uploadFailedRef.current = false;
    uploadLoopRef.current = null;
    pendingFinalizeDurationRef.current = null;
    fileBacklogBytesRef.current = 0;
    fileBacklogPartsRef.current = 0;
    clearTimers();
    setElapsedMs(0);
    setUploadedBytes(0);
    setTotalBytes(0);
    setBacklogBytes(0);
    setBacklogParts(0);
  }

  function abortLocalActivity(increment: boolean) {
    if (increment) generationRef.current++;
    clearTimers();
    stopStreamTracks();
    const recorder = recorderRef.current;
    recorderRef.current = null;
    detachRecorder(recorder);
    if (recorder && recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch {}
    }
    abortRef.current?.abort();
    abortRef.current = null;
    pollAbortRef.current?.abort();
    pollAbortRef.current = null;
    pollSeqRef.current++;
    pendingChunksRef.current = [];
    pendingBytesRef.current = 0;
    queueRef.current = [];
    uploadLoopRef.current = null;
    uploadFailedRef.current = false;
    finishingRef.current = false;
    capTriggeredRef.current = "";
  }

  function abortAdoptionRequest() {
    adoptionAbortRef.current?.abort();
    adoptionAbortRef.current = null;
    adoptionSeqRef.current++;
  }

  function clearAdoptionPreview() {
    adoptionPreviewRef.current = null;
    setAdoptionPreview(null);
    setAdoptionConfirmed(false);
  }

  function canPersistAdoptionUncertainty() {
    return meetingAdoptionTeardownEpoch === mountTeardownEpochRef.current;
  }

  function markAdoptionUncertain(mode: MeetingAdoptionMode, code: string, persist = true) {
    const recordingId = statusRef.current?.id ?? meetingIdRef.current;
    if (persist && workspaceId && noteId && recordingId && canPersistAdoptionUncertainty()) {
      writeAdoptionUncertainMarker(workspaceId, noteId, recordingId, mode, code);
    }
    adoptionPreviewRef.current = null;
    setAdoptionPreview(null);
    setAdoptionConfirmed(false);
    setAdoptionUncertainMode(mode);
    setAdoptionUncertain(true);
    setAdoptionOpen(false);
    setAdoptionPreviewing(false);
    setAdoptionCommitting(false);
    adoptionCommittingRef.current = false;
    setAdoptionError(t(adoptionUncertainMessageKey(mode) as never));
    setAdoptionErrorCode(code);
  }

  function restoreAdoptionUncertainty(recordingId: string) {
    if (!workspaceId || !noteId || !canPersistAdoptionUncertainty()) return;
    const marker = readAdoptionUncertainMarker(workspaceId, noteId, recordingId);
    if (!marker) return;
    adoptionDispatchedCommitRef.current = null;
    adoptionPreviewRef.current = null;
    setAdoptionPreview(null);
    setAdoptionConfirmed(false);
    setAdoptionMode(marker.mode);
    setAdoptionUncertainMode(marker.mode);
    setAdoptionUncertain(true);
    setAdoptionOpen(false);
    setAdoptionPreviewing(false);
    setAdoptionCommitting(false);
    adoptionCommittingRef.current = false;
    setAdoptionError(t(adoptionUncertainMessageKey(marker.mode) as never));
    setAdoptionErrorCode(marker.code);
  }

  function abandonAdoptionInFlight(showUncertain: boolean) {
    const dispatched = adoptionDispatchedCommitRef.current;
    adoptionDispatchedCommitRef.current = null;
    const hadRequest = Boolean(
      adoptionAbortRef.current ||
        adoptionPreviewRef.current ||
        adoptionPreviewing ||
        adoptionCommitting ||
        dispatched,
    );
    if (dispatched && workspaceId && noteId && canPersistAdoptionUncertainty()) {
      writeAdoptionUncertainMarker(
        dispatched.workspaceId,
        dispatched.noteId,
        dispatched.recordingId,
        dispatched.mode,
        "meeting_commit_uncertain",
      );
    }
    abortAdoptionRequest();
    adoptionPreviewRef.current = null;
    setAdoptionPreview(null);
    setAdoptionConfirmed(false);
    setAdoptionOpen(false);
    setAdoptionPreviewing(false);
    setAdoptionCommitting(false);
    adoptionCommittingRef.current = false;
    if (dispatched) {
      if (showUncertain && mountedRef.current) {
        setAdoptionUncertainMode(dispatched.mode);
        setAdoptionUncertain(true);
        setAdoptionError(t(adoptionUncertainMessageKey(dispatched.mode) as never));
        setAdoptionErrorCode("meeting_commit_uncertain");
      }
    } else if (hadRequest) {
      if (showUncertain) {
        setAdoptionError("");
        setAdoptionErrorCode("");
      }
    }
    return dispatched !== null;
  }

  function clearAdoptionSensitiveState(persistUncertain = true) {
    const dispatched = adoptionDispatchedCommitRef.current;
    if (dispatched) {
      if (persistUncertain && canPersistAdoptionUncertainty()) {
        writeAdoptionUncertainMarker(
          dispatched.workspaceId,
          dispatched.noteId,
          dispatched.recordingId,
          dispatched.mode,
          "meeting_commit_uncertain",
        );
      }
      adoptionDispatchedCommitRef.current = null;
    }
    abortAdoptionRequest();
    adoptionPreviewRef.current = null;
    setAdoptionPreview(null);
    setAdoptionConfirmed(false);
    setAdoptionOpen(false);
    setAdoptionPreviewing(false);
    setAdoptionCommitting(false);
    adoptionCommittingRef.current = false;
  }

  function resetAdoptionState() {
    clearAdoptionSensitiveState();
    setAdoptionMode(null);
    setAdoptionUncertainMode("append");
    setAdoptionTitle(t("meeting.newNoteTitle"));
    setAdoptionError("");
    setAdoptionErrorCode("");
    setAdoptionUnavailable(false);
    setAdoptionExpired(false);
    setAdoptionUncertain(false);
    setAdoptionRefreshWarning("");
    setAdoptionLoss(null);
    setAdoptionResult(null);
    adoptionTriggerRef.current = null;
  }

  function clearMeetingAfterAdoptionLoss(
    loss: "access" | "missing" | "expired",
    keepResult: MeetingAdoptionCommitResult | null = null,
  ) {
    const oldId = statusRef.current?.id ?? meetingIdRef.current;
    if (workspaceId && noteId && oldId) {
      clearAdoptionUncertainMarker(workspaceId, noteId, oldId);
    }
    adoptionDispatchedCommitRef.current = null;
    abortAdoptionRequest();
    adoptionPreviewRef.current = null;
    setAdoptionPreview(null);
    setAdoptionConfirmed(false);
    setAdoptionOpen(false);
    setAdoptionPreviewing(false);
    setAdoptionCommitting(false);
    adoptionCommittingRef.current = false;
    setAdoptionMode(null);
    setAdoptionUncertainMode("append");
    setAdoptionTitle(t("meeting.newNoteTitle"));
    setAdoptionUnavailable(false);
    setAdoptionExpired(loss === "expired");
    setAdoptionUncertain(false);
    setAdoptionRefreshWarning("");
    setAdoptionResult(keepResult);
    abortLocalActivity(true);
    statusRef.current = null;
    setStatus(null);
    meetingIdRef.current = null;
    setMeetingId(null);
    updatePhase("idle");
    resetProgress();
    labelsDraftRef.current = {};
    setLabelsDraft({});
    labelDirtyRef.current = false;
    setLabelBusy(false);
    setLabelError("");
    setLabelSuccess("");
    consentBindingRef.current = "";
    setConsentStep1(false);
    setConsentStep2(false);
    setRetryConsent(false);
    setDeleting(false);
    setRefreshing(false);
    setError("");
    setErrorCode("");
    setWarning("");
    setNotice("");
    recoveryMarkRef.current = "";
    setAdoptionLoss(loss);
  }

  function resetLocal(clearMessages = true) {
    statusRef.current = null;
    setStatus(null);
    meetingIdRef.current = null;
    setMeetingId(null);
    updatePhase("idle");
    resetProgress();
    resetAdoptionState();
    consentBindingRef.current = "";
    labelDirtyRef.current = false;
    labelsDraftRef.current = {};
    setLabelsDraft({});
    setLabelBusy(false);
    setLabelError("");
    setLabelSuccess("");
    setConsentStep1(false);
    setConsentStep2(false);
    setRetryConsent(false);
    setDeleting(false);
    setRefreshing(false);
    if (clearMessages) {
      setError("");
      setErrorCode("");
      setWarning("");
      setNotice("");
    }
  }

  function errorText(err: unknown): string {
    const code = apiDetail(err);
    const mapped = ERROR_KEYS[code];
    if (mapped) return t(mapped as never);
    const status = apiStatus(err);
    if (status === 403) return t("meeting.permissionDenied");
    if (status === 404) return t("meeting.notFound");
    if (status === 413) return t("meeting.tooLarge");
    if (status === 415) return t("meeting.formatInvalid");
    if (429 === status) return t("meeting.busy");
    if (status === 504) return t("meeting.timeout");
    return t("meeting.failed");
  }

  function safeErrorCode(err: unknown): string {
    const code = apiDetail(err);
    return ERROR_KEYS[code] ? code : "meeting_failed";
  }

  function statusErrorText(rec: MeetingRecording): string {
    const code = rec.error_code || "";
    const key = STATUS_ERROR_KEYS[code];
    if (key) return t(key as never);
    if (rec.state === "failed") return t("meeting.failedMessage");
    if (rec.state === "cancelled") return t("meeting.cancelledMessage");
    if (rec.state === "expired") return t("meeting.expiredMessage");
    return t("meeting.failed");
  }

  function defaultLabel(speakerId: string): string {
    return t("meeting.speakerFallback", { number: speakerNumber(speakerId) });
  }

  function noteConsentBinding(rec: MeetingRecording) {
    const binding = `${rec.manifest_sha256}:${rec.config_version}`;
    if (consentBindingRef.current !== binding) {
      consentBindingRef.current = binding;
      setConsentStep2(false);
      setRetryConsent(false);
    }
  }

  function syncLabelsFromStatus(next: MeetingStatus) {
    if (next.state !== "ready" || !next.transcript) return;
    const ids = speakerIdsFor(next.transcript);
    const serverLabels = next.transcript.speaker_labels || {};
    const nextDraft: Record<string, string> = {};
    for (const id of ids) {
      nextDraft[id] =
        typeof serverLabels[id] === "string" && serverLabels[id]
          ? serverLabels[id]
          : defaultLabel(id);
    }
    if (labelDirtyRef.current) {
      for (const id of ids) {
        if (id in labelsDraftRef.current)
          nextDraft[id] = labelsDraftRef.current[id] ?? nextDraft[id];
      }
    }
    labelsDraftRef.current = nextDraft;
    setLabelsDraft(nextDraft);
    if (!labelDirtyRef.current) setLabelError("");
  }

  function applyServerStatus(next: MeetingStatus, gen: number) {
    if (gen !== generationRef.current || !mountedRef.current) return;
    statusRef.current = next;
    setStatus(next);
    if (next.state === "expired") {
      try {
        if (sessionStorage.getItem(currentKey) === next.id) sessionStorage.removeItem(currentKey);
      } catch {}
    }
    if (next.total_bytes > capturedBytesRef.current) {
      capturedBytesRef.current = next.total_bytes;
    }
    setTotalBytes(Math.max(capturedBytesRef.current, next.total_bytes));
    if (next.state === "uploading") {
      if (
        phaseRef.current === "recording" ||
        phaseRef.current === "uploading" ||
        phaseRef.current === "finalizing" ||
        phaseRef.current === "requesting"
      ) {
        return;
      }
      updatePhase("recovering");
      return;
    }
    if (next.state === "sealed") {
      noteConsentBinding(next);
      updatePhase("sealed");
      setElapsedMs(next.duration_ms);
      return;
    }
    if (next.state === "queued" || next.state === "processing") {
      updatePhase(next.state);
      return;
    }
    if (next.state === "ready") {
      if (adoptionLoss) {
        setAdoptionLoss(null);
        setAdoptionError("");
        setAdoptionErrorCode("");
      }
      labelDirtyRef.current = false;
      syncLabelsFromStatus(next);
      updatePhase("ready");
      setElapsedMs(next.duration_ms);
      setConsentStep2(false);
      setRetryConsent(false);
      restoreAdoptionUncertainty(next.id);
      return;
    }
    if (next.state === "failed") {
      updatePhase("failed");
      setError(statusErrorText(next));
      return;
    }
    if (next.state === "cancelled") {
      updatePhase("cancelled");
      setNotice(t("meeting.cancelledMessage"));
      return;
    }
    if (next.state === "expired") {
      updatePhase("expired");
      setNotice(t("meeting.expiredMessage"));
      return;
    }
    if (next.state === "outcome_unknown") {
      noteConsentBinding(next);
      updatePhase("outcome_unknown");
      setRetryConsent(false);
      return;
    }
  }

  function startTimer(gen: number) {
    clearTimers();
    startedAtRef.current = performance.now();
    timerRef.current = window.setInterval(() => {
      if (gen !== generationRef.current || !mountedRef.current) return;
      const elapsed = Math.max(0, performance.now() - startedAtRef.current);
      setElapsedMs(elapsed);
      if (
        phaseRef.current === "recording" &&
        // Leave room for timer scheduling and the recorder's last complete packet.
        elapsed >=
          limitsRef.current.maxDurationMs - Math.min(1500, limitsRef.current.maxDurationMs / 2) &&
        !capTriggeredRef.current
      ) {
        capTriggeredRef.current = "duration";
        setWarning(t("meeting.stopReasonDuration", { minutes: maxMinutes }));
        finishRecording(gen);
      }
    }, 150);
  }

  async function uploadPartWithRetry(
    id: string,
    ordinal: number,
    blob: Blob,
    gen: number,
  ): Promise<void> {
    const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
    const sha = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    for (let attempt = 0; attempt < UPLOAD_ATTEMPTS; attempt++) {
      if (gen !== generationRef.current) throw new StoppedError();
      const controller = new AbortController();
      abortRef.current = controller;
      try {
        const res = await api<MeetingPartAck | null>(
          `/meetings/${encodeURIComponent(id)}/parts/${ordinal}`,
          {
            method: "PUT",
            body: blob,
            headers: { "Content-Type": "application/octet-stream" },
            signal: controller.signal,
          },
        );
        if (gen !== generationRef.current) throw new StoppedError();
        if (
          !isPartAck(res) ||
          res.ordinal !== ordinal ||
          !res.acknowledged ||
          res.bytes !== blob.size ||
          res.sha256 !== sha
        ) {
          throw new UncertainError();
        }
        return;
      } catch (err) {
        if (gen !== generationRef.current || isAbortError(err)) throw new StoppedError();
        if (err instanceof UncertainError) throw err;
        if (!retryable(err) || attempt === UPLOAD_ATTEMPTS - 1) throw err;
        await waitDelay(150 * (attempt + 1));
        if (gen !== generationRef.current) throw new StoppedError();
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
      }
    }
  }

  function ensureUpload(gen: number, id: string): Promise<void> {
    if (uploadLoopRef.current) return uploadLoopRef.current;
    let loop: Promise<void> | null = null;
    loop = (async () => {
      try {
        while (gen === generationRef.current) {
          const item = queueRef.current[0];
          if (!item) break;
          await uploadPartWithRetry(id, item.ordinal, item.blob, gen);
          if (gen !== generationRef.current) return;
          queueRef.current.shift();
          uploadedBytesRef.current += item.blob.size;
          publishProgress();
        }
      } catch (err) {
        if (gen !== generationRef.current || err instanceof StoppedError || isAbortError(err)) {
          return;
        }
        uploadFailedRef.current = true;
        if (!finishingRef.current) finishRecording(gen);
        if (mountedRef.current && gen === generationRef.current) {
          if (pendingFinalizeDurationRef.current !== null) updatePhase("upload_error");
          setError(err instanceof UncertainError ? t("meeting.partUncertain") : errorText(err));
          setErrorCode(err instanceof UncertainError ? "meeting_uncertain" : safeErrorCode(err));
          setWarning(t("meeting.uploadFailed"));
        }
      } finally {
        if (uploadLoopRef.current === loop) uploadLoopRef.current = null;
      }
    })();
    uploadLoopRef.current = loop;
    return loop;
  }

  function enqueuePart(blob: Blob, gen: number, id: string) {
    if (gen !== generationRef.current) return;
    if (nextOrdinalRef.current >= limitsRef.current.maxParts) {
      setError(t("meeting.tooLarge"));
      setErrorCode("meeting_too_large");
      abortLocalActivity(true);
      updatePhase("upload_error");
      return;
    }
    const ordinal = nextOrdinalRef.current;
    nextOrdinalRef.current += 1;
    queueRef.current.push({ ordinal, blob });
    publishProgress();
    if (!uploadFailedRef.current) void ensureUpload(gen, id);
  }

  function takeExactPending(count: number): Blob {
    const pieces: Blob[] = [];
    let remaining = count;
    while (remaining > 0 && pendingChunksRef.current.length > 0) {
      const first = pendingChunksRef.current[0] as Blob;
      if (first.size <= remaining) {
        pieces.push(first);
        pendingChunksRef.current.shift();
        remaining -= first.size;
      } else {
        pieces.push(first.slice(0, remaining));
        pendingChunksRef.current[0] = first.slice(remaining);
        remaining = 0;
      }
    }
    pendingBytesRef.current = Math.max(0, pendingBytesRef.current - count);
    return new Blob(pieces, { type: mimeRef.current || "application/octet-stream" });
  }

  function flushPending(gen: number, id: string) {
    if (pendingBytesRef.current <= 0) {
      pendingChunksRef.current = [];
      pendingBytesRef.current = 0;
      return;
    }
    const blob = new Blob(pendingChunksRef.current, {
      type: mimeRef.current || "application/octet-stream",
    });
    pendingChunksRef.current = [];
    pendingBytesRef.current = 0;
    enqueuePart(blob, gen, id);
  }

  function appendRecordingBlob(blob: Blob, gen: number, id: string) {
    if (!blob.size || gen !== generationRef.current) return;
    const { maxTotalBytes, maxPartBytes, maxParts, maxDurationMs } = limitsRef.current;
    const remaining = Math.min(maxTotalBytes, maxParts * maxPartBytes) - capturedBytesRef.current;
    if (blob.size > remaining || performance.now() - startedAtRef.current > maxDurationMs) {
      // An oversized final event cannot be trimmed safely. Never seal a partial stream.
      abortLocalActivity(true);
      updatePhase("upload_error");
      setWarning("");
      setError(t("meeting.captureIncomplete"));
      setErrorCode("meeting_capture_incomplete");
      return;
    }
    capturedBytesRef.current += blob.size;
    pendingChunksRef.current.push(blob);
    pendingBytesRef.current += blob.size;
    while (pendingBytesRef.current >= maxPartBytes) {
      enqueuePart(takeExactPending(maxPartBytes), gen, id);
    }
    publishProgress();
    // Reserve two more events, with a floor for quiet starts and variable bitrate.
    if (!finishingRef.current && remaining - blob.size <= Math.max(32768, 2 * blob.size)) {
      capTriggeredRef.current = "size";
      setWarning(t("meeting.stopReasonSize", { mib: maxMib }));
      finishRecording(gen);
      return;
    }
    let queued = pendingBytesRef.current;
    for (const item of queueRef.current) queued += item.blob.size;
    if (
      queued > 3 * limitsRef.current.maxPartBytes &&
      !capTriggeredRef.current &&
      phaseRef.current === "recording"
    ) {
      capTriggeredRef.current = "backpressure";
      setWarning(t("meeting.stopReasonBackpressure"));
      finishRecording(gen);
    }
  }

  async function finalizeRecording(gen: number, id: string, durationMs: number) {
    if (gen !== generationRef.current) return;
    updatePhase("finalizing");
    clearTimers();
    const estimate = Math.max(1, Math.round(durationMs));
    try {
      const res = await api<MeetingRecording | null>(
        `/meetings/${encodeURIComponent(id)}/finalize`,
        {
          method: "POST",
          headers: { "X-Meeting-Duration-Ms": String(estimate) },
          body: { duration_ms: estimate },
        },
      );
      if (gen !== generationRef.current || !mountedRef.current) return;
      const rec = normalizeRecording(res);
      if (
        !rec ||
        !matchesScope(rec, id) ||
        rec.state !== "sealed" ||
        !rec.audio_present ||
        rec.total_bytes !== capturedBytesRef.current ||
        rec.diarize !== statusRef.current?.diarize ||
        rec.format !== statusRef.current?.format ||
        rec.config_version !== statusRef.current?.config_version
      ) {
        const freshRaw = await api<MeetingStatus | null>(
          `/meetings/${encodeURIComponent(id)}`,
        ).catch(() => null);
        if (gen !== generationRef.current || !mountedRef.current) return;
        const fresh = scopedStatus(freshRaw, id);
        if (
          fresh?.state === "sealed" &&
          fresh.audio_present &&
          fresh.total_bytes === capturedBytesRef.current
        ) {
          applyServerStatus(fresh, gen);
          return;
        }
        updatePhase("upload_error");
        setWarning(t("meeting.finalizeUncertain"));
        return;
      }
      const previous = statusRef.current;
      const merged: MeetingStatus = {
        ...rec,
        acknowledged_parts: previous?.acknowledged_parts ?? [],
        acknowledged_ranges: previous?.acknowledged_ranges ?? [],
        transcript: null,
      };
      statusRef.current = merged;
      setStatus(merged);
      noteConsentBinding(merged);
      updatePhase("sealed");
      pendingFinalizeDurationRef.current = null;
      setConsentStep2(false);
      setElapsedMs(merged.duration_ms);
      clearTimers();
    } catch (err) {
      if (gen !== generationRef.current || !mountedRef.current || isAbortError(err)) return;
      clearTimers();
      updatePhase("upload_error");
      setError(errorText(err));
      setErrorCode(safeErrorCode(err));
    }
  }

  function finishRecording(gen: number) {
    if (gen !== generationRef.current) return;
    if (finishingRef.current) return;
    finishingRef.current = true;
    clearTimers();
    const id = meetingIdRef.current;
    if (!id) return;
    const recorder = recorderRef.current;
    const duration = Math.max(1, Math.ceil(performance.now() - startedAtRef.current));
    const complete = async () => {
      if (gen !== generationRef.current || !mountedRef.current) return;
      if (duration > limitsRef.current.maxDurationMs) {
        abortLocalActivity(true);
        updatePhase("upload_error");
        setWarning("");
        setError(t("meeting.captureIncomplete"));
        setErrorCode("meeting_capture_incomplete");
        return;
      }
      flushPending(gen, id);
      publishProgress();
      pendingFinalizeDurationRef.current = duration;
      if (uploadFailedRef.current) {
        updatePhase("upload_error");
        return;
      }
      updatePhase("uploading");
      if (queueRef.current.length > 0) {
        await ensureUpload(gen, id);
      }
      if (gen !== generationRef.current || !mountedRef.current) return;
      if (uploadFailedRef.current) return;
      if (uploadedBytesRef.current <= 0 && queueRef.current.length === 0) {
        updatePhase("upload_error");
        setError(t("meeting.noAudio"));
        setErrorCode("meeting_no_audio");
        return;
      }
      await finalizeRecording(gen, id, duration);
    };
    if (!recorder || recorder.state === "inactive") {
      stopStreamTracks();
      recorderRef.current = null;
      detachRecorder(recorder);
      void complete();
      return;
    }
    recorder.onstop = () => {
      if (recorderRef.current === recorder) recorderRef.current = null;
      detachRecorder(recorder);
      stopStreamTracks();
      if (gen !== generationRef.current || !mountedRef.current) return;
      void complete();
    };
    try {
      recorder.stop();
    } catch {
      recorderRef.current = null;
      detachRecorder(recorder);
      stopStreamTracks();
      void complete();
      return;
    }
    stopStreamTracks();
  }

  async function createDraft(
    gen: number,
    format: MeetingFormat,
    diarizeValue: boolean,
  ): Promise<MeetingRecording> {
    if (!noteId) throw new StoppedError();
    const idempotencyKey = makeIdempotencyKey();
    const body: MeetingCreateRequest = {
      format,
      diarize: diarizeValue,
      participant_consent: true,
      ...(preflight?.consent_version !== undefined
        ? { consent_version: preflight.consent_version }
        : {}),
      idempotency_key: idempotencyKey,
    };
    const res = await api<MeetingRecording | null>(
      `/notes/${encodeURIComponent(noteId)}/meetings`,
      {
        method: "POST",
        headers: { "Idempotency-Key": idempotencyKey },
        body,
      },
    );
    const rec = normalizeRecording(res);
    if (
      !rec ||
      !matchesScope(rec, rec.id) ||
      rec.format !== format ||
      rec.diarize !== diarizeValue ||
      rec.state !== "uploading" ||
      rec.total_bytes !== 0 ||
      !rec.audio_present ||
      rec.consent_version !== preflight?.consent_version ||
      rec.config_version !== preflight.config_version
    )
      throw new UncertainError();
    if (gen !== generationRef.current) {
      // No bytes can have been uploaded. Keep a scoped reference if cleanup fails.
      try {
        const result = await api<unknown>(`/meetings/${encodeURIComponent(rec.id)}`, {
          method: "DELETE",
          headers: { "X-Workspace-Id": rec.workspace_id },
        });
        if (!isRecord(result) || !matchesScope(result, rec.id) || result.ok !== true)
          throw new UncertainError();
      } catch {
        try {
          if (currentKey && !sessionStorage.getItem(currentKey))
            sessionStorage.setItem(currentKey, rec.id);
        } catch {}
      }
      throw new StoppedError();
    }
    return rec;
  }

  function adoptDraft(rec: MeetingRecording) {
    const full: MeetingStatus = {
      ...rec,
      acknowledged_parts: [],
      acknowledged_ranges: [],
      transcript: null,
    };
    statusRef.current = full;
    setStatus(full);
    meetingIdRef.current = rec.id;
    setMeetingId(rec.id);
    setAdoptionLoss(null);
    setAdoptionUncertain(false);
    setAdoptionRefreshWarning("");
    setAdoptionError("");
    setAdoptionErrorCode("");
    recoveryMarkRef.current = `${contextEpoch}:${rec.id}:${refreshToken}`;
    try {
      if (currentKey) sessionStorage.setItem(currentKey, rec.id);
    } catch {
      setWarning(t("meeting.statusUncertain"));
    }
  }

  async function startRecording() {
    if (
      disabled ||
      navigationPending ||
      !noteId ||
      !workspaceId ||
      preflightStatus !== "ready" ||
      !preflight?.enabled ||
      !preflight.ready ||
      !consentStep1 ||
      movementLocked()
    ) {
      return;
    }
    const candidate = pickRecorderMime();
    if (!candidate) {
      setError(t("meeting.unsupported"));
      setErrorCode("meeting_unsupported");
      return;
    }
    const format = AUDIO_FORMATS[normalizeMime(candidate)];
    if (!format) {
      setError(t("meeting.unsupported"));
      setErrorCode("meeting_unsupported");
      return;
    }
    const gen = ++generationRef.current;
    abortLocalActivity(false);
    generationRef.current = gen;
    resetProgress();
    setError("");
    setErrorCode("");
    setWarning("");
    setNotice("");
    setConsentStep2(false);
    setRetryConsent(false);
    setLabelError("");
    setLabelSuccess("");
    updatePhase("requesting");
    mimeRef.current = normalizeMime(candidate);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (
        gen !== generationRef.current ||
        !mountedRef.current ||
        disabled ||
        navigationPending ||
        !noteId ||
        !workspaceId
      ) {
        stopStreamTracks(stream);
        return;
      }
      streamRef.current = stream;
      for (const track of stream.getTracks()) {
        track.onended = () => {
          if (gen !== generationRef.current || !mountedRef.current) return;
          if (phaseRef.current === "requesting") {
            abortLocalActivity(true);
            updatePhase("idle");
            setWarning(t("meeting.micEnded"));
          } else if (phaseRef.current === "recording") {
            setWarning(t("meeting.micEnded"));
            finishRecording(gen);
          }
        };
      }
      let rec: MeetingRecording;
      try {
        rec = await createDraft(gen, format, diarize && preflight.supports_diarization !== false);
      } catch (err) {
        if (gen !== generationRef.current || !mountedRef.current) return;
        stopStreamTracks();
        updatePhase("idle");
        setError(err instanceof UncertainError ? t("meeting.createUncertain") : errorText(err));
        setErrorCode(err instanceof UncertainError ? "meeting_uncertain" : safeErrorCode(err));
        return;
      }
      if (gen !== generationRef.current || !mountedRef.current) return;
      adoptDraft(rec);
      let recorder: MediaRecorder;
      try {
        recorder = new MediaRecorder(stream, { mimeType: candidate });
      } catch {
        streamRef.current = stream;
        stopStreamTracks();
        updatePhase("upload_error");
        setError(t("meeting.unsupported"));
        setErrorCode("meeting_unsupported");
        return;
      }
      recorderRef.current = recorder;
      {
        recorder.ondataavailable = (event: BlobEvent) => {
          if (gen !== generationRef.current || !mountedRef.current) return;
          const blob = event.data;
          if (!blob || !blob.size || !meetingIdRef.current) return;
          appendRecordingBlob(blob, gen, meetingIdRef.current);
        };
        recorder.onerror = () => {
          if (gen !== generationRef.current || !mountedRef.current) return;
          clearTimers();
          stopStreamTracks();
          const active = recorderRef.current;
          recorderRef.current = null;
          detachRecorder(active);
          updatePhase("upload_error");
          setError(t("meeting.failed"));
          setErrorCode("meeting_failed");
        };
        try {
          recorder.start(250);
        } catch {
          stopStreamTracks();
          recorderRef.current = null;
          detachRecorder(recorder);
          updatePhase("upload_error");
          setError(t("meeting.unsupported"));
          setErrorCode("meeting_unsupported");
          return;
        }
        updatePhase("recording");
        setElapsedMs(0);
        startTimer(gen);
        publishProgress();
      }
    } catch (err) {
      if (gen !== generationRef.current || !mountedRef.current) return;
      stopStreamTracks();
      clearTimers();
      updatePhase("idle");
      const name = err && typeof err === "object" && "name" in err ? String(err.name) : "";
      if (
        name === "NotAllowedError" ||
        name === "PermissionDeniedError" ||
        name === "SecurityError"
      ) {
        setError(t("meeting.micDenied"));
        setErrorCode("meeting_mic_denied");
      } else if (name === "NotSupportedError") {
        setError(t("meeting.unsupported"));
        setErrorCode("meeting_unsupported");
      } else {
        setError(t("meeting.failed"));
        setErrorCode("meeting_failed");
      }
    }
  }

  function movementLocked(): boolean {
    return (
      phaseRef.current === "requesting" ||
      phaseRef.current === "recording" ||
      phaseRef.current === "uploading" ||
      phaseRef.current === "finalizing" ||
      phaseRef.current === "transcribing" ||
      deleting
    );
  }

  async function probeFileDuration(file: File, format: MeetingFormat): Promise<number | null> {
    // Read container metadata only. Blob URLs violate the page CSP and decoded PCM
    // can be much larger than the upload. The server still measures every file.
    try {
      const head = new DataView(await file.slice(0, 65536).arrayBuffer());
      if (format === "wav") {
        if (
          head.getUint32(0) !== 0x52494646 ||
          head.getUint32(8) !== 0x57415645 ||
          head.getUint32(4, true) !== file.size - 8
        )
          return null;
        let rate = 0;
        let align = 0;
        for (let i = 12; i + 8 <= head.byteLength; ) {
          const tag = head.getUint32(i);
          const size = head.getUint32(i + 4, true);
          if (i + 8 + size > file.size) return null;
          if (tag === 0x666d7420) {
            // fmt
            if (size < 16 || rate || head.getUint16(i + 8, true) !== 1) return null;
            rate = head.getUint32(i + 16, true);
            align = head.getUint16(i + 20, true);
            const bits = head.getUint16(i + 22, true);
            if (
              !rate ||
              !align ||
              !bits ||
              bits % 8 ||
              align * 8 !== head.getUint16(i + 10, true) * bits ||
              rate !== head.getUint32(i + 12, true) * align
            )
              return null;
          }
          if (tag === 0x64617461 && rate && size && size % align === 0)
            return Math.ceil((size * 1000) / rate);
          i += 8 + size + (size % 2);
        }
      }
      if (format === "mp4") {
        // Skip mdat by size, including when moov follows the payload.
        let end = file.size;
        let movie = false;
        let offset = 0;
        for (let n = 0; n < 64 && offset < end; n++) {
          const box = new DataView(await file.slice(offset, offset + 48).arrayBuffer());
          const extended = box.getUint32(0) === 1;
          const size = extended ? Number(box.getBigUint64(8)) : box.getUint32(0);
          const header = extended ? 16 : 8;
          if (size < header || offset + size > end) return null;
          if (!movie && box.getUint32(4) === 0x6d6f6f76) {
            movie = true;
            end = offset + size;
            offset += header;
            continue;
          }
          if (movie && box.getUint32(4) === 0x6d766864) {
            const version = box.getUint8(header);
            const scaleOffset = header + (version ? 20 : 12);
            if (version > 1 || size < scaleOffset + (version ? 12 : 8)) return null;
            const scale = box.getUint32(scaleOffset);
            const ticks = version
              ? Number(box.getBigUint64(scaleOffset + 4))
              : box.getUint32(scaleOffset + 4);
            return scale && ticks ? Math.ceil((ticks * 1000) / scale) : null;
          }
          offset += size;
        }
      }
      if (format === "ogg" && head.getUint32(0) === 0x4f676753) {
        const start = 27 + head.getUint8(26);
        const opus = head.getBigUint64(start) === 0x4f70757348656164n;
        if (
          !opus &&
          (head.getUint32(start) !== 0x01766f72 || head.getUint32(start + 3) !== 0x72626973)
        )
          return null;
        const rate = opus ? 48000 : head.getUint32(start + 12, true);
        const delay = opus ? head.getUint16(start + 10, true) : 0;
        const tail = new DataView(await file.slice(-65536).arrayBuffer());
        for (let i = tail.byteLength - 27; i >= 0; i--) {
          if (
            tail.getUint32(i) !== 0x4f676753 ||
            !(tail.getUint8(i + 5) & 4) ||
            tail.getUint32(i + 14) !== head.getUint32(14)
          )
            continue;
          const count = tail.getUint8(i + 26);
          let end = i + 27 + count;
          for (let j = 0; j < count; j++) end += tail.getUint8(i + 27 + j);
          if (end !== tail.byteLength) continue;
          const samples = Number(tail.getBigUint64(i + 6, true)) - delay;
          return rate && samples > 0 ? Math.ceil((samples * 1000) / rate) : null;
        }
      }
      if (format === "webm" && head.getUint32(0) === 0x1a45dfa3) {
        // Walk Segment Info only. Streaming files may omit Duration.
        let offset = 0;
        let end = head.byteLength;
        let info = false;
        let scale = 1000000;
        let duration = 0;
        while (offset < end) {
          const width = Math.clz32(head.getUint8(offset)) - 23;
          if (width > 4) return null;
          let tag = 0;
          for (let j = 0; j < width; j++) tag = tag * 256 + head.getUint8(offset++);
          const first = head.getUint8(offset++);
          const length = Math.clz32(first) - 23;
          if (length > 8) return null;
          let size = first & (255 >> length);
          for (let j = 1; j < length; j++) size = size * 256 + head.getUint8(offset++);
          if (!info && tag === 0x18538067) continue;
          if (offset + size > end) return null;
          if (!info && tag === 0x1549a966) {
            info = true;
            end = offset + size;
            continue;
          }
          if (info && tag === 0x2ad7b1 && size <= 8) {
            scale = 0;
            for (let j = 0; j < size; j++) scale = scale * 256 + head.getUint8(offset + j);
          }
          if (info && tag === 0x4489 && (size === 4 || size === 8)) {
            duration = size === 4 ? head.getFloat32(offset) : head.getFloat64(offset);
          }
          offset += size;
        }
        if (scale && Number.isFinite(duration) && duration > 0)
          return Math.ceil((duration * scale) / 1000000);
      }
    } catch {
      // Missing or incomplete metadata is not evidence of an in-range duration.
    }
    return null;
  }

  async function uploadFile(file: File) {
    if (
      disabled ||
      navigationPending ||
      !noteId ||
      !workspaceId ||
      preflightStatus !== "ready" ||
      !preflight?.enabled ||
      !preflight.ready ||
      !consentStep1 ||
      movementLocked()
    ) {
      return;
    }
    const format = formatFromFile(file);
    if (!format || !preflight.formats.includes(format)) {
      setError(t("meeting.formatInvalid"));
      setErrorCode("meeting_format_invalid");
      return;
    }
    if (!file.size) {
      setError(t("meeting.noAudio"));
      setErrorCode("meeting_no_audio");
      return;
    }
    if (file.size > limitsRef.current.maxTotalBytes) {
      setError(t("meeting.tooLarge"));
      setErrorCode("meeting_too_large");
      return;
    }
    if (Math.ceil(file.size / limitsRef.current.maxPartBytes) > limitsRef.current.maxParts) {
      setError(t("meeting.tooLarge"));
      setErrorCode("meeting_too_large");
      return;
    }
    const gen = ++generationRef.current;
    abortLocalActivity(false);
    generationRef.current = gen;
    resetProgress();
    setError("");
    setErrorCode("");
    setWarning("");
    setNotice("");
    setConsentStep2(false);
    setRetryConsent(false);
    setLabelError("");
    setLabelSuccess("");
    updatePhase("requesting");
    mimeRef.current = format === "webm" ? "audio/webm" : `audio/${format}`;
    const duration = await probeFileDuration(file, format);
    if (gen !== generationRef.current || !mountedRef.current) return;
    if (duration !== null && duration > limitsRef.current.maxDurationMs) {
      updatePhase("idle");
      setError(t("meeting.durationTooLong"));
      setErrorCode("meeting_duration_too_long");
      return;
    }
    if (duration === null) setWarning(t("meeting.durationUnknown"));
    capturedBytesRef.current = file.size;
    fileBacklogBytesRef.current = file.size;
    fileBacklogPartsRef.current = Math.ceil(file.size / limitsRef.current.maxPartBytes);
    publishProgress();
    let rec: MeetingRecording;
    try {
      rec = await createDraft(gen, format, diarize && preflight.supports_diarization !== false);
    } catch (err) {
      if (gen !== generationRef.current || !mountedRef.current) return;
      updatePhase("idle");
      setError(err instanceof UncertainError ? t("meeting.createUncertain") : errorText(err));
      setErrorCode(err instanceof UncertainError ? "meeting_uncertain" : safeErrorCode(err));
      return;
    }
    if (gen !== generationRef.current || !mountedRef.current) return;
    adoptDraft(rec);
    updatePhase("uploading");
    startTimer(gen);

    try {
      const partBytes = limitsRef.current.maxPartBytes;
      let offset = 0;
      let ordinal = 0;
      while (offset < file.size) {
        if (gen !== generationRef.current) throw new StoppedError();
        const end = Math.min(file.size, offset + partBytes);
        const slice = file.slice(offset, end, "application/octet-stream");
        await uploadPartWithRetry(rec.id, ordinal, slice, gen);
        if (gen !== generationRef.current) throw new StoppedError();
        offset = end;
        ordinal += 1;
        uploadedBytesRef.current += slice.size;
        fileBacklogBytesRef.current = Math.max(0, file.size - offset);
        fileBacklogPartsRef.current = Math.max(
          0,
          Math.ceil((file.size - offset) / limitsRef.current.maxPartBytes),
        );
        publishProgress();
      }
      if (gen !== generationRef.current) return;
      updatePhase("finalizing");
      // Unknown metadata still requires independent server measurement.
      await finalizeRecording(gen, rec.id, duration ?? 1);
    } catch (err) {
      if (
        gen !== generationRef.current ||
        !mountedRef.current ||
        err instanceof StoppedError ||
        isAbortError(err)
      ) {
        return;
      }
      clearTimers();
      updatePhase("upload_error");
      fileBacklogBytesRef.current = 0;
      fileBacklogPartsRef.current = 0;
      setError(err instanceof UncertainError ? t("meeting.partUncertain") : errorText(err));
      setErrorCode(err instanceof UncertainError ? "meeting_uncertain" : safeErrorCode(err));
      setWarning(t("meeting.fileUploadIncomplete"));
    }
  }

  function onFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !consentStep1 || disabled || navigationPending) return;
    if (phaseRef.current !== "idle") return;
    void uploadFile(file);
  }

  function stopCapture() {
    const gen = generationRef.current;
    if (phaseRef.current === "recording") {
      finishRecording(gen);
    } else if (phaseRef.current === "requesting") {
      void cancelActive();
    }
  }

  async function cancelActive() {
    if (meetingIdRef.current) return deleteNow(false);
    abortLocalActivity(true);
    resetLocal();
  }

  async function recoverStatus(id: string) {
    abandonAdoptionInFlight(true);
    const gen = ++generationRef.current;
    abortLocalActivity(false);
    generationRef.current = gen;
    meetingIdRef.current = id;
    setMeetingId(id);
    updatePhase("recovering");
    setError("");
    setErrorCode("");
    setWarning("");
    setNotice("");
    try {
      const raw = await api<MeetingStatus | null>(`/meetings/${encodeURIComponent(id)}`);
      if (gen !== generationRef.current || !mountedRef.current) return;
      if (raw === null) {
        setError(t("meeting.statusUncertain"));
        setErrorCode("meeting_status_uncertain");
        return;
      }
      const next = scopedStatus(raw, id);
      if (!next) {
        setError(t("meeting.statusUncertain"));
        setErrorCode("meeting_status_uncertain");
        return;
      }
      capturedBytesRef.current = next.total_bytes;
      uploadedBytesRef.current = next.total_bytes;
      setUploadedBytes(next.total_bytes);
      setTotalBytes(next.total_bytes);
      applyServerStatus(next, gen);
      if (next.state === "queued" || next.state === "processing") startPolling(id, gen);
    } catch (err) {
      if (gen !== generationRef.current || !mountedRef.current) return;
      setError(errorText(err));
      setErrorCode(safeErrorCode(err));
    }
  }

  function retryRecover() {
    if (!meetingIdRef.current) return;
    setRefreshing(true);
    void recoverStatus(meetingIdRef.current).finally(() => {
      if (mountedRef.current) setRefreshing(false);
    });
  }

  function startPolling(id: string, gen: number) {
    pollSeqRef.current++;
    const token = pollSeqRef.current;
    pollAbortRef.current?.abort();
    const controller = new AbortController();
    pollAbortRef.current = controller;
    let delay = POLL_INITIAL_MS;
    let failures = 0;
    void (async () => {
      while (
        gen === generationRef.current &&
        token === pollSeqRef.current &&
        mountedRef.current &&
        !controller.signal.aborted
      ) {
        try {
          await waitDelay(delay, controller.signal);
        } catch {
          return;
        }
        if (
          gen !== generationRef.current ||
          token !== pollSeqRef.current ||
          !mountedRef.current ||
          controller.signal.aborted
        ) {
          return;
        }
        let raw: MeetingStatus | null;
        try {
          raw = await api<MeetingStatus | null>(`/meetings/${encodeURIComponent(id)}`, {
            signal: controller.signal,
          });
        } catch (err) {
          if (
            controller.signal.aborted ||
            gen !== generationRef.current ||
            token !== pollSeqRef.current ||
            isAbortError(err)
          ) {
            return;
          }
          failures += 1;
          if (failures >= 5) {
            setError(t("meeting.statusUncertain"));
            setErrorCode("meeting_status_uncertain");
            return;
          }
          delay = Math.min(POLL_MAX_MS, Math.round(delay * 1.5));
          continue;
        }
        if (gen !== generationRef.current || token !== pollSeqRef.current || !mountedRef.current) {
          return;
        }
        const next = scopedStatus(raw, id);
        if (!next || next.state === "uploading" || next.state === "sealed") {
          failures += 1;
          if (failures >= 3) {
            setError(t("meeting.statusUncertain"));
            setErrorCode("meeting_status_uncertain");
            return;
          }
          delay = Math.min(POLL_MAX_MS, Math.round(delay * 1.5));
          continue;
        }
        failures = 0;
        applyServerStatus(next, gen);
        if (next.state === "queued" || next.state === "processing") {
          delay = Math.min(POLL_MAX_MS, Math.round(delay * 1.5));
          continue;
        }
        return;
      }
    })();
  }

  async function transcribe(explicitRetry: boolean) {
    const current = statusRef.current;
    const id = meetingIdRef.current;
    if (
      !current ||
      !id ||
      !current.audio_present ||
      !current.manifest_sha256 ||
      disabled ||
      navigationPending
    )
      return;
    if (current.state === "sealed") {
      if (!consentStep2) return;
    } else if (current.state === "outcome_unknown") {
      if (!explicitRetry || !retryConsent) return;
    } else {
      return;
    }
    const gen = ++generationRef.current;
    pollAbortRef.current?.abort();
    pollSeqRef.current++;
    setError("");
    setErrorCode("");
    setWarning("");
    setNotice("");
    updatePhase("transcribing");
    const body: MeetingTranscribeRequest = {
      manifest_sha256: current.manifest_sha256,
      config_version: current.config_version,
      provider_consent: true,
      ...(current.state === "outcome_unknown" ? { retry_uncertain: true } : {}),
    };
    try {
      const res = await api<MeetingRecording | null>(
        `/meetings/${encodeURIComponent(id)}/transcribe`,
        { method: "POST", body },
      );
      if (gen !== generationRef.current || !mountedRef.current) return;
      const rec = normalizeRecording(res);
      if (
        !rec ||
        !matchesScope(rec, id) ||
        rec.state !== "queued" ||
        !rec.audio_present ||
        rec.revision !== current.revision + 1 ||
        rec.format !== current.format ||
        rec.total_bytes !== current.total_bytes ||
        rec.duration_ms !== current.duration_ms ||
        rec.manifest_sha256 !== current.manifest_sha256 ||
        rec.config_version !== current.config_version
      ) {
        const freshRaw = await api<MeetingStatus | null>(
          `/meetings/${encodeURIComponent(id)}`,
        ).catch(() => null);
        if (gen !== generationRef.current || !mountedRef.current) return;
        const fresh = scopedStatus(freshRaw, id);
        if (
          fresh &&
          fresh.state !== "uploading" &&
          fresh.config_version === current.config_version
        ) {
          applyServerStatus(fresh, gen);
          if (fresh.state === "queued" || fresh.state === "processing") {
            startPolling(id, gen);
          } else if (fresh.state === "sealed") {
            updatePhase("sealed");
            setWarning(t("meeting.transcribeUncertain"));
          }
          return;
        }
        updatePhase(current.state === "outcome_unknown" ? "outcome_unknown" : "sealed");
        setWarning(t("meeting.transcribeUncertain"));
        return;
      }
      const merged: MeetingStatus = {
        ...current,
        ...rec,
        acknowledged_parts: current.acknowledged_parts,
        acknowledged_ranges: current.acknowledged_ranges,
        transcript: current.transcript,
      };
      if (gen !== generationRef.current || !mountedRef.current) return;
      applyServerStatus(merged, gen);
      if (merged.state === "queued" || merged.state === "processing") {
        startPolling(id, gen);
      }
    } catch (err) {
      if (gen !== generationRef.current || !mountedRef.current || isAbortError(err)) return;
      updatePhase(current.state === "outcome_unknown" ? "outcome_unknown" : "sealed");
      setError(errorText(err));
      setErrorCode(safeErrorCode(err));
      if (apiStatus(err) === 409 && apiDetail(err) === "meeting_not_sealed") {
        void recoverStatus(id);
      }
    }
  }

  function validateLabelsPayload(): Record<string, string> | null {
    const current = statusRef.current;
    if (!current?.transcript) return null;
    const ids = speakerIdsFor(current.transcript);
    if (ids.length === 0 || ids.length > 64) return null;
    const labels: Record<string, string> = {};
    for (const id of ids) {
      const raw =
        labelsDraftRef.current[id] ?? current.transcript.speaker_labels[id] ?? defaultLabel(id);
      if (
        typeof raw !== "string" ||
        raw !== raw.trim() ||
        raw.length < 1 ||
        raw.length > 80 ||
        /[<>]/.test(raw) ||
        /[\u0000-\u001f\u007f]/.test(raw)
      ) {
        return null;
      }
      labels[id] = raw;
    }
    return labels;
  }

  async function saveLabels() {
    const current = statusRef.current;
    const id = meetingIdRef.current;
    if (!current || !id || current.state !== "ready" || !current.transcript || labelBusy) return;
    const labels = validateLabelsPayload();
    if (!labels) {
      setLabelError(t("meeting.labelInvalid"));
      setLabelSuccess("");
      return;
    }
    setLabelBusy(true);
    setLabelError("");
    setLabelSuccess("");
    const gen = generationRef.current;
    const revision = current.revision;
    try {
      const res = await api<MeetingLabelsResult | null>(
        `/meetings/${encodeURIComponent(id)}/labels`,
        { method: "PATCH", body: { revision, labels } },
      );
      if (gen !== generationRef.current || !mountedRef.current) return;
      if (
        res === null ||
        !isRecord(res) ||
        !matchesScope(res, id) ||
        res.revision !== revision + 1 ||
        !isRecord(res.speaker_labels) ||
        Object.values(res.speaker_labels).some((v) => typeof v !== "string") ||
        Object.entries(labels).some(([key, label]) => res.speaker_labels[key] !== label)
      ) {
        const freshRaw = await api<MeetingStatus | null>(
          `/meetings/${encodeURIComponent(id)}`,
        ).catch(() => null);
        if (gen !== generationRef.current || !mountedRef.current) return;
        const fresh = scopedStatus(freshRaw, id);
        if (fresh?.state === "ready" && fresh.transcript) {
          statusRef.current = fresh;
          setStatus(fresh);
          labelDirtyRef.current = true;
        }
        setLabelError(t("meeting.labelsUncertain"));
        return;
      }
      const savedLabels: Record<string, string> = {};
      for (const [key, value] of Object.entries(res.speaker_labels)) {
        if (typeof value === "string") savedLabels[key] = value;
      }
      const ids = speakerIdsFor(current.transcript);
      const nextDraft: Record<string, string> = {};
      for (const sid of ids) {
        nextDraft[sid] = savedLabels[sid] ?? labels[sid] ?? defaultLabel(sid);
      }
      const updated: MeetingStatus = {
        ...current,
        revision: res.revision,
        transcript: { ...current.transcript, speaker_labels: savedLabels },
      };
      statusRef.current = updated;
      setStatus(updated);
      labelsDraftRef.current = nextDraft;
      setLabelsDraft(nextDraft);
      labelDirtyRef.current = false;
      setLabelSuccess(t("meeting.labelsSaved"));
    } catch (err) {
      if (gen !== generationRef.current || !mountedRef.current || isAbortError(err)) return;
      const code = apiDetail(err);
      const status = apiStatus(err);
      if (status === 409 && code === "meeting_revision_conflict") {
        setLabelError(t("meeting.revisionConflict"));
        const freshRaw = await api<MeetingStatus | null>(
          `/meetings/${encodeURIComponent(id)}`,
        ).catch(() => null);
        if (gen !== generationRef.current || !mountedRef.current) return;
        const fresh = scopedStatus(freshRaw, id);
        if (fresh?.state === "ready" && fresh.transcript) {
          statusRef.current = fresh;
          setStatus(fresh);
          const ids = speakerIdsFor(fresh.transcript);
          const serverLabels = fresh.transcript.speaker_labels || {};
          const merged: Record<string, string> = {};
          for (const sid of ids) {
            merged[sid] =
              labelsDraftRef.current[sid] !== undefined
                ? labelsDraftRef.current[sid]
                : serverLabels[sid] || defaultLabel(sid);
          }
          labelsDraftRef.current = merged;
          setLabelsDraft(merged);
          labelDirtyRef.current = true;
        }
        return;
      }
      if (status === 409 && (code === "meeting_draft_expired" || code === "meeting_not_ready")) {
        setLabelError(errorText(err));
        const freshRaw = await api<MeetingStatus | null>(
          `/meetings/${encodeURIComponent(id)}`,
        ).catch(() => null);
        if (gen !== generationRef.current || !mountedRef.current) return;
        const fresh = scopedStatus(freshRaw, id);
        if (fresh && fresh.id === id) applyServerStatus(fresh, gen);
        return;
      }
      setLabelError(errorText(err));
    } finally {
      if (mountedRef.current && gen === generationRef.current) setLabelBusy(false);
    }
  }

  async function deleteNow(removeAudio = true) {
    const id = meetingIdRef.current;
    if (!id || deleting || statusRef.current?.id !== id) return;
    abandonAdoptionInFlight(true);
    abortLocalActivity(true);
    const gen = generationRef.current;
    setDeleting(true);
    setError("");
    setWarning("");
    setNotice("");
    updatePhase("recovering");
    try {
      if (removeAudio) {
        const audio = await api<unknown>(`/meetings/${encodeURIComponent(id)}/audio`, {
          method: "DELETE",
        });
        if (gen !== generationRef.current || !mountedRef.current) return;
        if (
          !isRecord(audio) ||
          !matchesScope(audio, id) ||
          audio.ok !== true ||
          audio.audio_deleted !== true ||
          audio.audio_present !== false ||
          typeof audio.state !== "string" ||
          !["cancelled", "ready", "expired"].includes(audio.state)
        )
          throw new UncertainError();
      }
      const receipt = await api<unknown>(`/meetings/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      if (gen !== generationRef.current || !mountedRef.current) return;
      if (!isRecord(receipt) || !matchesScope(receipt, id) || receipt.ok !== true)
        throw new UncertainError();
      try {
        if (sessionStorage.getItem(currentKey) === id) sessionStorage.removeItem(currentKey);
      } catch {}
      if (workspaceId && noteId) clearAdoptionUncertainMarker(workspaceId, noteId, id);
      resetLocal();
      if (removeAudio) setNotice(t("meeting.deleted"));
    } catch {
      if (gen !== generationRef.current || !mountedRef.current) return;
      setDeleting(false);
      setError(t("meeting.deleteUncertain"));
      setErrorCode("meeting_delete_uncertain");
    }
  }

  async function finalizeRecovered() {
    const current = statusRef.current;
    const id = meetingIdRef.current;
    if (
      !current ||
      !id ||
      disabled ||
      navigationPending ||
      deleting ||
      !canFinalizeRecovered(current)
    )
      return;
    const gen = ++generationRef.current;
    abortLocalActivity(false);
    generationRef.current = gen;
    setError("");
    setWarning("");
    await finalizeRecording(gen, id, current.duration_ms || 1);
  }

  function canFinalizeRecovered(next: MeetingStatus): boolean {
    if (next.state !== "uploading") return false;
    if (!next.audio_present) return false;
    if (next.error_code === "audio_deleted") return false;
    const expires = Date.parse(next.expires_at);
    if (!Number.isFinite(expires) || expires <= Date.now()) return false;
    const parts = [...new Set(next.acknowledged_parts)].sort((a, b) => a - b);
    if (parts.length === 0 || parts.length > limitsRef.current.maxParts) return false;
    for (let i = 0; i < parts.length; i++) if (parts[i] !== i) return false;
    return next.total_bytes > 0;
  }

  function admissionGateReady(): boolean {
    return (
      !disabled &&
      Boolean(currentKey) &&
      preflightStatus === "ready" &&
      preflight?.enabled === true &&
      preflight.ready === true
    );
  }

  function classifyAdoptionFailure(err: unknown, commit: boolean): AdoptionFailure {
    const status = apiStatus(err);
    const code = apiCode(err);
    const detail = apiDetail(err);
    if (
      code === "meeting_adoption_response_unreadable" ||
      detail === "Meeting adoption response unreadable"
    ) {
      return commit
        ? {
            kind: "uncertain",
            code: "meeting_commit_uncertain",
            messageKey: "meeting.adoptUncertain",
            clear: true,
          }
        : {
            kind: "failed",
            code: "meeting_adoption_response_unreadable",
            messageKey: "meeting.adoptUnreadable",
            clear: true,
          };
    }
    if (status === 0) {
      return commit
        ? {
            kind: "uncertain",
            code: "meeting_network_error",
            messageKey: "meeting.adoptUncertain",
            clear: true,
          }
        : {
            kind: "failed",
            code: "meeting_network_error",
            messageKey: "meeting.adoptNetworkError",
            clear: true,
          };
    }
    if (status === 401) {
      return {
        kind: "denied",
        code: "session_expired",
        messageKey: "meeting.adoptSessionExpired",
        clear: true,
        unavailable: true,
        close: true,
      };
    }
    if (status === 403) {
      if (detail === "adoption_confirmation_required") {
        return {
          kind: "denied",
          code: detail,
          messageKey: "meeting.adoptConfirmationRequired",
          clear: true,
        };
      }
      return {
        kind: "denied",
        code: detail === "adoption_access_denied" ? detail : "adoption_access_denied",
        messageKey: "meeting.adoptAccessDenied",
        clear: true,
        close: true,
        loss: "access",
      };
    }
    if (status === 404) {
      if (detail.startsWith("Note not found")) {
        return {
          kind: "failed",
          code: "note_unavailable",
          messageKey: "meeting.noteUnavailable",
          clear: true,
          loss: "missing",
        };
      }
      if (
        detail.startsWith("Meeting not found") ||
        detail === "not_found" ||
        detail === "meeting_not_found"
      ) {
        return {
          kind: "disabled",
          code: "meeting_not_found",
          messageKey: "meeting.notFound",
          clear: true,
          unavailable: true,
          close: true,
          loss: "missing",
        };
      }
      return {
        kind: "disabled",
        code: detail === "meetings_disabled" ? detail : "meetings_disabled",
        messageKey: "meeting.adoptDisabled404",
        clear: true,
        unavailable: true,
        close: true,
      };
    }
    if (status === 409) {
      if (detail === "audience_too_broad") {
        return {
          kind: "blocked",
          code: detail,
          messageKey: "meeting.adoptBlockedAudience",
          clear: true,
        };
      }
      if (detail === "collaborative_target" || detail === "collaboration_required") {
        return {
          kind: "blocked",
          code: detail,
          messageKey: "meeting.adoptBlockedCollaboration",
          clear: true,
        };
      }
      if (detail === "meetings_disabled" || detail === "meetings_unconfigured") {
        return {
          kind: "disabled",
          code: detail,
          messageKey: "meeting.adoptDisabled404",
          clear: true,
          unavailable: true,
          close: true,
        };
      }
      if (detail === "meeting_draft_expired" || detail === "meeting_expired") {
        return {
          kind: "expired",
          code: detail,
          messageKey: "meeting.adoptExpired",
          clear: true,
          expired: true,
          close: true,
          loss: "expired",
        };
      }
      if (detail === "meeting_not_ready") {
        return {
          kind: "stale",
          code: detail,
          messageKey: "meeting.adoptNotReady",
          clear: true,
          refreshStatus: true,
        };
      }
      if (detail === "adoption_precondition_stale" || detail === "meeting_revision_conflict") {
        return {
          kind: "stale",
          code: detail,
          messageKey: "meeting.adoptStale",
          clear: true,
          refreshStatus: true,
        };
      }
      if (detail === "Access changed; retry request") {
        if (commit) {
          return {
            kind: "uncertain",
            code: "access_changed",
            messageKey: "meeting.adoptUncertain",
            clear: true,
          };
        }
        return {
          kind: "stale",
          code: "access_changed",
          messageKey: "meeting.adoptPolicyChanged",
          clear: true,
          refreshStatus: true,
        };
      }
      return {
        kind: "stale",
        code: detail || "meeting_adoption_conflict",
        messageKey: "meeting.adoptConflict",
        clear: true,
        refreshStatus: true,
      };
    }
    if (status === 410) {
      return {
        kind: "expired",
        code: detail === "meeting_draft_expired" ? detail : "meeting_expired",
        messageKey: "meeting.adoptExpired",
        clear: true,
        expired: true,
        close: true,
        loss: "expired",
      };
    }
    if (status === 413) {
      return {
        kind: "failed",
        code: "meeting_too_large",
        messageKey: "meeting.adoptTooLarge",
        clear: true,
      };
    }
    if (status === 400) {
      return {
        kind: "failed",
        code: detail || "meeting_request_invalid",
        messageKey: "meeting.adoptRequestInvalid",
        clear: true,
      };
    }
    if (detail === "meeting_storage_failed") {
      return {
        kind: "failed",
        code: detail,
        messageKey: "meeting.adoptStorageFailed",
        clear: true,
      };
    }
    if (commit && detail === "meeting_commit_failed") {
      return {
        kind: "failed",
        code: detail,
        messageKey: "meeting.adoptCommitFailed",
        clear: true,
      };
    }
    if (commit && (detail === "meeting_commit_uncertain" || status >= 500)) {
      return {
        kind: "uncertain",
        code: detail === "meeting_commit_uncertain" ? detail : "meeting_commit_uncertain",
        messageKey: "meeting.adoptUncertain",
        clear: true,
      };
    }
    if (detail === "meeting_commit_uncertain") {
      return {
        kind: "uncertain",
        code: detail,
        messageKey: "meeting.adoptUncertain",
        clear: true,
      };
    }
    return {
      kind: "failed",
      code: detail || "meeting_adoption_failed",
      messageKey: commit ? "meeting.adoptCommitFailed" : "meeting.adoptPreviewFailed",
      clear: true,
    };
  }

  function adoptionPreviewMatches(
    preview: MeetingAdoptionPreview,
    mode: MeetingAdoptionMode,
    recordingId: string,
    recordingRevision: number,
    expectedNoteRevision: number | null,
    requestedTitle: string | null,
  ): boolean {
    if (
      preview.mode !== mode ||
      preview.workspace_id !== workspaceId ||
      preview.recording_id !== recordingId ||
      preview.recording_revision !== recordingRevision
    ) {
      return false;
    }
    if (mode === "append") {
      return (
        preview.target_note_id === noteId && preview.expected_note_revision === expectedNoteRevision
      );
    }
    return (
      preview.target_note_id === null &&
      preview.expected_note_revision === null &&
      requestedTitle !== null &&
      preview.title === requestedTitle
    );
  }

  function adoptionPreviewStale(preview: MeetingAdoptionPreview | null): boolean {
    if (!preview) return false;
    const current = statusRef.current;
    if (!current || current.state !== "ready" || current.id !== preview.recording_id) return true;
    if (current.revision !== preview.recording_revision) return true;
    if (preview.workspace_id !== workspaceId) return true;
    if (preview.mode === "append") {
      return preview.target_note_id !== noteId || preview.expected_note_revision === null;
    }
    return preview.target_note_id !== null || preview.expected_note_revision !== null;
  }

  function supportingReadLoss(err: unknown): {
    loss: "access" | "missing" | "expired";
    code: string;
    messageKey: string;
  } | null {
    const status = apiStatus(err);
    const detail = apiDetail(err);
    if (status === 403) {
      return {
        loss: "access",
        code: detail === "adoption_access_denied" ? detail : "adoption_access_denied",
        messageKey: "meeting.adoptAccessDenied",
      };
    }
    if (status === 404) {
      if (detail.startsWith("Note not found")) {
        return {
          loss: "missing",
          code: "note_unavailable",
          messageKey: "meeting.noteUnavailable",
        };
      }
      return {
        loss: "missing",
        code: "meeting_not_found",
        messageKey: "meeting.notFound",
      };
    }
    if (status === 410) {
      return {
        loss: "expired",
        code: detail === "meeting_draft_expired" ? detail : "meeting_expired",
        messageKey: "meeting.adoptExpired",
      };
    }
    return null;
  }

  async function refreshRecordingForAdoption(gen: number): Promise<"ok" | "lost"> {
    const id = meetingIdRef.current;
    if (!id) return "ok";
    try {
      const raw = await api<MeetingStatus | null>(`/meetings/${encodeURIComponent(id)}`);
      if (gen !== generationRef.current || !mountedRef.current || meetingIdRef.current !== id) {
        return "ok";
      }
      const fresh = scopedStatus(raw, id);
      if (!fresh) return "ok";
      capturedBytesRef.current = Math.max(capturedBytesRef.current, fresh.total_bytes);
      applyServerStatus(fresh, gen);
      return "ok";
    } catch (err) {
      if (
        gen !== generationRef.current ||
        !mountedRef.current ||
        meetingIdRef.current !== id ||
        isAbortError(err)
      ) {
        return "ok";
      }
      const loss = supportingReadLoss(err);
      if (!loss) return "ok";
      clearAdoptionPreview();
      clearMeetingAfterAdoptionLoss(loss.loss);
      setAdoptionError(t(loss.messageKey as never));
      setAdoptionErrorCode(loss.code);
      return "lost";
    }
  }

  async function previewAdoption(mode: MeetingAdoptionMode) {
    const currentStatus = statusRef.current;
    const id = meetingIdRef.current;
    const scopeKey = currentKey;
    const lockedNow = navigationPending || deleting;
    if (
      !admissionGateReady() ||
      lockedNow ||
      accessDenied ||
      !noteId ||
      !workspaceId ||
      !currentStatus ||
      currentStatus.state !== "ready" ||
      !currentStatus.transcript ||
      currentStatus.id !== id ||
      adoptionUnavailable ||
      adoptionExpired ||
      adoptionUncertain ||
      adoptionResult ||
      adoptionPreviewing ||
      adoptionCommitting
    ) {
      return;
    }
    const title = adoptionTitleValue(adoptionTitle);
    if (mode === "append") {
      const guard = editorAdoptionGuardRef.current;
      if (guard.composing || guard.dirty) {
        abortAdoptionRequest();
        clearAdoptionPreview();
        setAdoptionMode("append");
        setAdoptionOpen(false);
        setAdoptionError(
          t(
            (guard.composing
              ? "meeting.adoptBlockedComposing"
              : "meeting.adoptBlockedDraft") as never,
          ),
        );
        setAdoptionErrorCode(
          guard.composing ? "meeting_adoption_composing" : "meeting_adoption_dirty",
        );
        return;
      }
    }
    if (mode === "create" && adoptionTitleInvalid(adoptionTitle)) {
      abortAdoptionRequest();
      clearAdoptionPreview();
      setAdoptionMode("create");
      setAdoptionOpen(true);
      setAdoptionError(t("meeting.adoptTitleInvalid"));
      setAdoptionErrorCode("meeting_request_invalid");
      return;
    }
    const gen = generationRef.current;
    const seq = ++adoptionSeqRef.current;
    adoptionAbortRef.current?.abort();
    const controller = new AbortController();
    adoptionAbortRef.current = controller;
    adoptionCommittingRef.current = false;
    setAdoptionCommitting(false);
    setAdoptionMode(mode);
    setAdoptionOpen(true);
    setAdoptionPreviewing(true);
    setAdoptionError("");
    setAdoptionErrorCode("");
    clearAdoptionPreview();
    let expectedNoteRevision: number | null = null;
    try {
      if (mode === "append") {
        const noteRaw = await api<unknown>(`/notes/${encodeURIComponent(noteId)}`, {
          signal: controller.signal,
        });
        if (
          gen !== generationRef.current ||
          seq !== adoptionSeqRef.current ||
          !mountedRef.current ||
          controller.signal.aborted ||
          scopeKey !== currentKey
        ) {
          return;
        }
        expectedNoteRevision = noteRevisionFor(noteRaw, noteId, workspaceId);
        if (expectedNoteRevision === null) {
          clearAdoptionPreview();
          setAdoptionError(t("meeting.adoptUnreadable"));
          setAdoptionErrorCode("meeting_adoption_response_unreadable");
          return;
        }
        const guard = editorAdoptionGuardRef.current;
        if (guard.composing || guard.dirty) {
          clearAdoptionPreview();
          setAdoptionMode("append");
          setAdoptionOpen(false);
          setAdoptionError(
            t(
              (guard.composing
                ? "meeting.adoptBlockedComposing"
                : "meeting.adoptBlockedDraft") as never,
            ),
          );
          setAdoptionErrorCode(
            guard.composing ? "meeting_adoption_composing" : "meeting_adoption_dirty",
          );
          return;
        }
        if (guard.revision === null || guard.revision !== expectedNoteRevision) {
          clearAdoptionPreview();
          setAdoptionMode("append");
          setAdoptionOpen(false);
          setAdoptionError(t("meeting.adoptBlockedRevision"));
          setAdoptionErrorCode("meeting_revision_conflict");
          return;
        }
      }
      const rec = statusRef.current;
      if (
        !rec ||
        rec.id !== id ||
        rec.state !== "ready" ||
        !rec.transcript ||
        rec.revision !== currentStatus.revision ||
        gen !== generationRef.current ||
        seq !== adoptionSeqRef.current ||
        !mountedRef.current ||
        scopeKey !== currentKey
      ) {
        clearAdoptionPreview();
        setAdoptionError(t("meeting.adoptStale"));
        setAdoptionErrorCode("meeting_revision_conflict");
        void refreshRecordingForAdoption(gen);
        return;
      }
      const request: MeetingAdoptionPreviewRequest =
        mode === "append"
          ? {
              mode: "append",
              target_note_id: noteId,
              expected_note_revision: expectedNoteRevision as number,
              expected_recording_revision: rec.revision,
            }
          : {
              mode: "create",
              title,
              expected_recording_revision: rec.revision,
            };
      const raw = await api<unknown>(`/meetings/${encodeURIComponent(id)}/adopt/preview`, {
        method: "POST",
        body: request,
        signal: controller.signal,
      });
      if (
        gen !== generationRef.current ||
        seq !== adoptionSeqRef.current ||
        !mountedRef.current ||
        controller.signal.aborted ||
        scopeKey !== currentKey
      ) {
        return;
      }
      if (
        !isMeetingAdoptionPreview(raw) ||
        !adoptionPreviewMatches(
          raw,
          mode,
          id,
          rec.revision,
          expectedNoteRevision,
          mode === "create" ? title : null,
        )
      ) {
        clearAdoptionPreview();
        setAdoptionError(t("meeting.adoptUnreadable"));
        setAdoptionErrorCode("meeting_adoption_response_unreadable");
        return;
      }
      adoptionPreviewRef.current = raw;
      setAdoptionPreview(raw);
      setAdoptionConfirmed(false);
      setAdoptionError("");
      setAdoptionErrorCode("");
    } catch (err) {
      if (
        gen !== generationRef.current ||
        seq !== adoptionSeqRef.current ||
        !mountedRef.current ||
        isAbortError(err)
      ) {
        return;
      }
      const failure = classifyAdoptionFailure(err, false);
      if (failure.loss) {
        clearAdoptionPreview();
        clearMeetingAfterAdoptionLoss(failure.loss);
        setAdoptionError(t(failure.messageKey as never));
        setAdoptionErrorCode(failure.code);
        return;
      }
      if (failure.clear) clearAdoptionPreview();
      if (failure.unavailable) setAdoptionUnavailable(true);
      if (failure.expired) setAdoptionExpired(true);
      if (failure.close) setAdoptionOpen(false);
      if (failure.kind === "uncertain") {
        markAdoptionUncertain(mode, failure.code);
        return;
      }
      let message = t(failure.messageKey as never);
      if (failure.refreshStatus) {
        await refreshRecordingForAdoption(gen);
        if (
          gen !== generationRef.current ||
          seq !== adoptionSeqRef.current ||
          !mountedRef.current ||
          scopeKey !== currentKey
        ) {
          return;
        }
        message = t(failure.messageKey as never);
      }
      setAdoptionError(message);
      setAdoptionErrorCode(failure.code);
    } finally {
      if (gen === generationRef.current && seq === adoptionSeqRef.current && mountedRef.current) {
        setAdoptionPreviewing(false);
        if (adoptionAbortRef.current === controller) adoptionAbortRef.current = null;
      }
    }
  }

  async function commitAdoption() {
    const preview = adoptionPreviewRef.current;
    const currentStatus = statusRef.current;
    const scopeKey = currentKey;
    const lockedNow = navigationPending || deleting;
    if (
      !preview ||
      !adoptionConfirmed ||
      !admissionGateReady() ||
      lockedNow ||
      accessDenied ||
      !noteId ||
      !workspaceId ||
      !currentStatus ||
      currentStatus.state !== "ready" ||
      !currentStatus.transcript ||
      currentStatus.id !== preview.recording_id ||
      preview.workspace_id !== workspaceId ||
      adoptionPreviewStale(preview) ||
      adoptionPreviewing ||
      adoptionCommitting ||
      adoptionUnavailable ||
      adoptionExpired ||
      adoptionUncertain ||
      adoptionResult
    ) {
      return;
    }
    if (preview.mode === "append") {
      const guard = editorAdoptionGuardRef.current;
      if (
        guard.composing ||
        guard.dirty ||
        guard.revision === null ||
        guard.revision !== preview.expected_note_revision
      ) {
        clearAdoptionPreview();
        setAdoptionMode("append");
        setAdoptionOpen(false);
        setAdoptionError(
          t(
            (guard.composing
              ? "meeting.adoptBlockedComposing"
              : guard.dirty
                ? "meeting.adoptBlockedDraft"
                : "meeting.adoptBlockedRevision") as never,
          ),
        );
        setAdoptionErrorCode(
          guard.composing
            ? "meeting_adoption_composing"
            : guard.dirty
              ? "meeting_adoption_dirty"
              : "meeting_revision_conflict",
        );
        return;
      }
    }
    if (adoptionPreviewContradictory(preview)) {
      setAdoptionError(t("meeting.adoptContradictoryPreview"));
      setAdoptionErrorCode("meeting_adoption_contradictory_preview");
      return;
    }
    const gen = generationRef.current;
    const seq = ++adoptionSeqRef.current;
    adoptionAbortRef.current?.abort();
    const controller = new AbortController();
    adoptionAbortRef.current = controller;
    adoptionCommittingRef.current = true;
    adoptionDispatchedCommitRef.current = {
      workspaceId: workspaceId as string,
      noteId: noteId as string,
      recordingId: preview.recording_id,
      mode: preview.mode,
    };
    setAdoptionCommitting(true);
    setAdoptionConfirmed(false);
    setAdoptionError("");
    setAdoptionErrorCode("");
    setAdoptionRefreshWarning("");
    const request: MeetingAdoptionCommitRequest =
      preview.mode === "append"
        ? {
            mode: "append",
            target_note_id: preview.target_note_id as string,
            expected_note_revision: preview.expected_note_revision as number,
            expected_recording_revision: preview.recording_revision,
            proposal_digest: preview.proposal_digest,
            human_confirmed: true,
          }
        : {
            mode: "create",
            title: preview.title,
            expected_recording_revision: preview.recording_revision,
            proposal_digest: preview.proposal_digest,
            human_confirmed: true,
          };
    try {
      const raw = await api<unknown>(
        `/meetings/${encodeURIComponent(preview.recording_id)}/adopt`,
        { method: "POST", body: request, signal: controller.signal },
      );
      if (
        gen !== generationRef.current ||
        seq !== adoptionSeqRef.current ||
        !mountedRef.current ||
        controller.signal.aborted ||
        scopeKey !== currentKey
      ) {
        return;
      }
      if (!isMeetingAdoptionCommitResult(raw) || !adoptionCommitResultMatches(raw, preview)) {
        adoptionDispatchedCommitRef.current = null;
        clearAdoptionPreview();
        markAdoptionUncertain(preview.mode, "meeting_commit_uncertain");
        return;
      }
      adoptionDispatchedCommitRef.current = null;
      let refreshResult: MeetingAdoptionRefreshOutcome = "refreshed";
      if (raw.mode === "append" && onMeetingAdopted) {
        try {
          refreshResult = (await onMeetingAdopted(raw)) ?? "refreshed";
        } catch {
          refreshResult = "partial";
        }
        if (
          gen !== generationRef.current ||
          seq !== adoptionSeqRef.current ||
          !mountedRef.current ||
          controller.signal.aborted ||
          scopeKey !== currentKey
        ) {
          return;
        }
      }
      if (
        refreshResult === "loss-access" ||
        refreshResult === "loss-missing" ||
        refreshResult === "loss-expired"
      ) {
        const loss = refreshResult.slice("loss-".length) as "access" | "missing" | "expired";
        clearAdoptionPreview();
        clearMeetingAfterAdoptionLoss(loss, raw);
        setAdoptionError(
          t(
            (loss === "access"
              ? "meeting.adoptAccessDenied"
              : loss === "missing"
                ? "meeting.notFound"
                : "meeting.adoptExpired") as never,
          ),
        );
        setAdoptionErrorCode(
          loss === "access"
            ? "adoption_access_denied"
            : loss === "missing"
              ? "meeting_not_found"
              : "meeting_expired",
        );
        return;
      }
      const current = statusRef.current;
      if (current && current.id === raw.recording_id) {
        const updated: MeetingStatus = { ...current, revision: raw.recording_revision };
        statusRef.current = updated;
        setStatus(updated);
      }
      clearAdoptionPreview();
      setAdoptionOpen(false);
      setAdoptionPreviewing(false);
      setAdoptionCommitting(false);
      adoptionCommittingRef.current = false;
      setAdoptionError("");
      setAdoptionErrorCode("");
      setAdoptionRefreshWarning(
        refreshResult === "reconcile"
          ? t("meeting.adoptRefreshReconcile")
          : refreshResult === "partial"
            ? t("meeting.adoptRefreshPartial")
            : "",
      );
      setAdoptionResult(raw);
    } catch (err) {
      if (
        gen !== generationRef.current ||
        seq !== adoptionSeqRef.current ||
        !mountedRef.current ||
        isAbortError(err)
      ) {
        return;
      }
      adoptionDispatchedCommitRef.current = null;
      const failure = classifyAdoptionFailure(err, true);
      if (failure.loss) {
        clearAdoptionPreview();
        clearMeetingAfterAdoptionLoss(failure.loss);
        setAdoptionError(t(failure.messageKey as never));
        setAdoptionErrorCode(failure.code);
        return;
      }
      if (failure.clear) clearAdoptionPreview();
      if (failure.unavailable) setAdoptionUnavailable(true);
      if (failure.expired) setAdoptionExpired(true);
      if (failure.close) setAdoptionOpen(false);
      if (failure.kind === "uncertain") {
        markAdoptionUncertain(preview.mode, failure.code);
        return;
      }
      if (failure.refreshStatus) {
        await refreshRecordingForAdoption(gen);
        if (
          gen !== generationRef.current ||
          seq !== adoptionSeqRef.current ||
          !mountedRef.current ||
          scopeKey !== currentKey
        ) {
          return;
        }
      }
      setAdoptionError(t(failure.messageKey as never));
      setAdoptionErrorCode(failure.code);
    } finally {
      if (gen === generationRef.current && seq === adoptionSeqRef.current && mountedRef.current) {
        setAdoptionCommitting(false);
        adoptionCommittingRef.current = false;
        if (adoptionAbortRef.current === controller) adoptionAbortRef.current = null;
      }
    }
  }

  function cancelAdoptionPreview() {
    if (adoptionCommittingRef.current) return;
    abortAdoptionRequest();
    adoptionPreviewRef.current = null;
    setAdoptionPreview(null);
    setAdoptionConfirmed(false);
    setAdoptionOpen(false);
    setAdoptionPreviewing(false);
    setAdoptionError("");
    setAdoptionErrorCode("");
    setAdoptionRefreshWarning("");
    const trigger = adoptionTriggerRef.current;
    window.requestAnimationFrame(() => {
      if (trigger && trigger.isConnected && !trigger.disabled) trigger.focus();
    });
  }

  function recheckAdoption() {
    if (!adoptionUncertain || adoptionCommittingRef.current) return;
    const recordingId = statusRef.current?.id ?? meetingIdRef.current;
    if (workspaceId && noteId && recordingId) {
      clearAdoptionUncertainMarker(workspaceId, noteId, recordingId);
    }
    setAdoptionUncertain(false);
    setAdoptionUncertainMode("append");
    setAdoptionOpen(false);
    setAdoptionError("");
    setAdoptionErrorCode("");
    setAdoptionRefreshWarning("");
    void refreshRecordingForAdoption(generationRef.current);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current++;
      const dispatched = adoptionDispatchedCommitRef.current;
      if (dispatched) {
        if (canPersistAdoptionUncertainty()) {
          writeAdoptionUncertainMarker(
            dispatched.workspaceId,
            dispatched.noteId,
            dispatched.recordingId,
            dispatched.mode,
            "meeting_commit_uncertain",
          );
        }
        adoptionDispatchedCommitRef.current = null;
      }
      adoptionAbortRef.current?.abort();
      adoptionAbortRef.current = null;
      adoptionSeqRef.current++;
      adoptionPreviewRef.current = null;
      adoptionCommittingRef.current = false;
      abortLocalActivity(false);
    };
  }, []);

  useEffect(() => {
    if (disabled || !preflight || preflight.supports_diarization === false) return;
    if (!diarizeTouchedRef.current) {
      setDiarize(preflight.diarization_default !== false);
    }
  }, [preflight, disabled]);

  useLayoutEffect(() => {
    abortLocalActivity(true);
    resetLocal(true);
    recoveryMarkRef.current = "";
    diarizeTouchedRef.current = false;
    if (preflight && preflight.supports_diarization !== false) {
      setDiarize(preflight.diarization_default !== false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, workspaceId, noteId, principalId, contextEpoch, accessDenied]);

  useEffect(() => {
    recoveryMarkRef.current = "";
  }, [refreshToken]);

  useEffect(() => {
    if (navigationPending) {
      abandonAdoptionInFlight(true);
      abortLocalActivity(true);
      updatePhase("idle");
      resetProgress();
    }
  }, [navigationPending, invalidationToken]);

  useEffect(() => {
    if (adoptionLoss) return;
    resetAdoptionState();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meetingId]);

  useEffect(() => {
    const preview = adoptionPreviewRef.current;
    if (!preview || !status || status.id !== preview.recording_id) return;
    if (status.revision !== preview.recording_revision) {
      clearAdoptionPreview();
      setAdoptionError(t("meeting.adoptStale"));
      setAdoptionErrorCode("meeting_revision_conflict");
      setAdoptionOpen(true);
      void refreshRecordingForAdoption(generationRef.current);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status?.id, status?.revision]);

  useEffect(() => {
    if (
      disabled ||
      !workspaceId ||
      !noteId ||
      preflightStatus !== "ready" ||
      navigationPending ||
      movementLocked()
    ) {
      return;
    }
    let known: string | null;
    try {
      known = sessionStorage.getItem(currentKey);
    } catch {
      return;
    }
    if (!known || !RECORDING_ID.test(known)) return;
    const mark = `${contextEpoch}:${known}:${refreshToken}`;
    if (recoveryMarkRef.current === mark) return;
    recoveryMarkRef.current = mark;
    void recoverStatus(known);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    api,
    currentKey,
    workspaceId,
    noteId,
    contextEpoch,
    preflightStatus,
    disabled,
    navigationPending,
    refreshToken,
  ]);

  const active = !disabled && Boolean(currentKey);
  const preflightReady =
    active &&
    preflightStatus === "ready" &&
    preflight?.enabled === true &&
    preflight.ready === true;
  const locked = navigationPending || deleting;

  useEffect(() => {
    if (!adoptionOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      if (adoptionCommittingRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      cancelAdoptionPreview();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adoptionOpen]);

  useEffect(() => {
    if (!adoptionOpen) return;
    const frame = window.requestAnimationFrame(() => {
      const sheet = adoptionSheetRef.current;
      if (!sheet) return;
      if (!sheet.contains(document.activeElement)) sheet.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [adoptionOpen]);

  useEffect(() => {
    if (
      (!active || disabled || accessDenied) &&
      (adoptionPreviewRef.current ||
        adoptionDispatchedCommitRef.current ||
        adoptionOpen ||
        adoptionPreviewing ||
        adoptionCommitting)
    ) {
      abandonAdoptionInFlight(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, disabled, accessDenied, adoptionOpen, adoptionPreviewing, adoptionCommitting]);

  const recording = phase === "recording";
  const requesting = phase === "requesting";
  const uploadingPhase = phase === "uploading" || phase === "finalizing";
  const transcript = status?.state === "ready" ? status.transcript : null;
  const speakerIds = transcript ? speakerIdsFor(transcript) : [];
  const displayErrorCode = errorCode || "meeting_failed";
  const manifest = status?.manifest_sha256 ?? "";
  const configVersion = status?.config_version ?? 0;
  const providerLabel = preflight?.provider ?? "deepgram_nova3_ko";
  const recipientLabel = preflight?.recipient ?? "api.deepgram.com";
  const showRecovery = phase === "recovering";
  const recoveryCanFinalize = Boolean(status && !error && canFinalizeRecovered(status));
  const showDelete = Boolean(meetingId && status?.id === meetingId);
  const blockedVisible =
    !preflightReady &&
    phase !== "recovering" &&
    phase !== "sealed" &&
    phase !== "ready" &&
    !meetingId;

  function blockedMessage(): string {
    if (disabled) return disabledReason || t("meeting.disabled");
    if (!noteId || !workspaceId) return disabledReason || t("voice.saveFirst");
    if (preflightStatus === "loading" || preflightStatus === "idle") return t("meeting.checking");
    if (preflightStatus === "error") return t("meeting.preflightError");
    if (preflightCode === "collaboration_required") return t("meeting.collaborative");
    if (preflightCode === "meetings_disabled" || preflightCode === "deployment_disabled") {
      return t("meeting.deploymentDisabledEditor");
    }
    if (
      preflightCode === "meetings_unconfigured" ||
      (preflight && preflight.enabled && !preflight.ready)
    ) {
      return t("meeting.unconfiguredEditor");
    }
    if (preflight && !preflight.enabled) return t("meeting.workspaceDisabled");
    return t("meeting.workspaceDisabled");
  }

  const adoptionGateReady =
    preflightReady &&
    Boolean(transcript) &&
    Boolean(status) &&
    status?.state === "ready" &&
    status.id === meetingId &&
    Boolean(noteId) &&
    Boolean(workspaceId) &&
    !accessDenied;
  const adoptionStalePreview = adoptionPreviewStale(adoptionPreview);
  const adoptionBroad = adoptionPreview
    ? adoptionPreview.public_read ||
      adoptionPreview.has_share_links ||
      adoptionPreview.has_direct_shares ||
      !adoptionPreview.restricted
    : false;
  const adoptionContradictory = Boolean(
    adoptionPreview && adoptionPreviewContradictory(adoptionPreview),
  );
  const adoptionAppendEditorBlocked =
    editorComposing || editorDirty || editorRevision === null || editorRevision < 1;
  const adoptionDisabled =
    !adoptionGateReady ||
    locked ||
    adoptionUnavailable ||
    adoptionExpired ||
    adoptionUncertain ||
    Boolean(adoptionResult) ||
    adoptionPreviewing ||
    adoptionCommitting;
  const canConfirmAdoption = Boolean(
    adoptionPreview &&
      adoptionConfirmed &&
      !adoptionDisabled &&
      !adoptionStalePreview &&
      !adoptionContradictory &&
      adoptionPreview.workspace_id === workspaceId &&
      adoptionPreview.recording_id === status?.id &&
      adoptionPreview.recording_revision === status?.revision &&
      (adoptionPreview.mode !== "append" ||
        (adoptionPreview.target_note_id === noteId &&
          adoptionPreview.expected_note_revision !== null &&
          !adoptionAppendEditorBlocked &&
          adoptionPreview.expected_note_revision === editorRevision)) &&
      (adoptionPreview.mode !== "create" ||
        (adoptionPreview.target_note_id === null &&
          adoptionPreview.expected_note_revision === null)),
  );
  let adoptionStatusText = t("meeting.adoptIntroStatus");
  if (adoptionResult) {
    adoptionStatusText = t(
      adoptionResult.mode === "append" ? "meeting.adoptedAppend" : "meeting.adoptedCreate",
    );
  } else if (adoptionUncertain) {
    adoptionStatusText = t(adoptionUncertainMessageKey(adoptionUncertainMode) as never);
  } else if (adoptionError) {
    adoptionStatusText = adoptionError;
  } else if (adoptionUnavailable) {
    adoptionStatusText = t("meeting.adoptDisabled404");
  } else if (adoptionExpired) {
    adoptionStatusText = t("meeting.adoptExpired");
  } else if (!adoptionGateReady) {
    adoptionStatusText = blockedMessage();
  } else if (adoptionPreview) {
    adoptionStatusText = t("meeting.adoptPreviewReadyStatus");
  }

  return (
    <section
      className="meeting-recording"
      aria-label={t("meeting.tabMeeting")}
      data-meeting-phase={phase}
      data-meeting-blocked={blockedVisible ? "true" : undefined}
      data-meeting-state={status?.state ?? ""}
      data-meeting-id={meetingId ?? ""}
      data-meeting-diarize={diarize ? "true" : "false"}
      data-meeting-manifest={manifest}
      data-meeting-config-version={configVersion ? String(configVersion) : ""}
      data-meeting-uploaded-bytes={String(uploadedBytes)}
      data-meeting-total-bytes={String(totalBytes)}
      data-meeting-backlog-bytes={String(backlogBytes)}
      data-meeting-backlog-parts={String(backlogParts)}
    >
      <div className="meeting-head">
        <b>{t("meeting.tabMeeting")}</b>
        <span
          className="meeting-timer"
          role="timer"
          aria-label={t("meeting.timerLabel")}
          data-meeting-timer="true"
        >
          {formatClock(elapsedMs)}
        </span>
      </div>

      {adoptionLoss ? (
        <div
          className="meeting-adopt meeting-adopt-lost"
          data-meeting-adopt="true"
          data-meeting-adopt-loss={adoptionLoss}
          data-meeting-adopt-unavailable={adoptionLoss !== "expired" ? "true" : "false"}
          data-meeting-adopt-expired={adoptionLoss === "expired" ? "true" : "false"}
          data-meeting-adopt-mode=""
        >
          <p className="meeting-status" role="status" data-meeting-adopt-status="true">
            {adoptionError || t("meeting.adoptRecoveryRequired")}
          </p>
          {adoptionResult ? (
            <p
              className="meeting-success"
              role="status"
              data-meeting-adopt-result="true"
              data-meeting-adopt-outcome={adoptionResult.mode}
            >
              {t(
                adoptionResult.mode === "append"
                  ? "meeting.adoptedAppend"
                  : "meeting.adoptedCreate",
              )}
            </p>
          ) : null}
          <p className="meeting-hint">{t("meeting.adoptRecoveryRequired")}</p>
          <div className="meeting-actions">
            <button type="button" className="btn line" data-meeting-adopt-append="true" disabled>
              {t("meeting.appendToNote")}
            </button>
            <button type="button" className="btn line" data-meeting-adopt-create="true" disabled>
              {t("meeting.createNewNote")}
            </button>
          </div>
          {adoptionError ? (
            <p
              className="meeting-error"
              role="alert"
              data-meeting-adopt-error="true"
              data-meeting-adopt-code={adoptionErrorCode || undefined}
            >
              {adoptionError}
            </p>
          ) : null}
        </div>
      ) : null}

      {!preflightReady &&
      phase !== "recovering" &&
      phase !== "sealed" &&
      phase !== "ready" &&
      !meetingId ? (
        <p className="meeting-status" role="status" data-meeting-blocked="true">
          {blockedMessage()}
        </p>
      ) : null}

      {preflightReady ||
      (!accessDenied && (requesting || recording || uploadingPhase || Boolean(meetingId))) ? (
        <>
          {phase === "idle" ? (
            <div className="meeting-preflight">
              <p className="meeting-disclosure">
                {t("meeting.providerDisclosure", {
                  provider: providerLabel,
                  recipient: recipientLabel,
                })}
              </p>
              <p className="meeting-disclosure">
                {t("meeting.retentionDisclosure", { hours: preflight?.audio_expiry_hours ?? 24 })}
              </p>
              <p className="meeting-disclosure">
                {t("meeting.limitsDisclosure", {
                  minutes: maxMinutes,
                  mib: maxMib,
                  partMib,
                })}
              </p>
              <label className="meeting-consent">
                <input
                  type="checkbox"
                  checked={consentStep1}
                  disabled={locked}
                  data-meeting-participant-consent="true"
                  onChange={(e) => {
                    setConsentStep1(e.target.checked);
                    setError("");
                    setErrorCode("");
                  }}
                />
                <span>{t("meeting.consentStep1")}</span>
              </label>
              <div className="meeting-options">
                <label className="meeting-check">
                  <input
                    type="checkbox"
                    checked={diarize}
                    disabled={locked || preflight?.supports_diarization === false}
                    data-meeting-diarize="true"
                    onChange={(e) => {
                      diarizeTouchedRef.current = true;
                      setDiarize(e.target.checked);
                    }}
                  />
                  <span>{t("meeting.diarizeLabel")}</span>
                </label>
                <p className="meeting-hint">{t("meeting.diarizeHint")}</p>
              </div>
              <div className="meeting-actions">
                <button
                  type="button"
                  className="btn pri"
                  data-meeting-start="true"
                  disabled={!consentStep1 || locked || !pickRecorderMime()}
                  onClick={() => void startRecording()}
                >
                  {t("meeting.startRecording")}
                </button>
                <label
                  className={
                    "btn line meeting-upload-btn" + (!consentStep1 || locked ? " is-disabled" : "")
                  }
                  aria-disabled={!consentStep1 || locked || undefined}
                >
                  <span>{t("meeting.uploadAudio")}</span>
                  <input
                    className="vh"
                    type="file"
                    accept=".webm,.ogg,.mp4,.wav,audio/webm,audio/ogg,audio/mp4,audio/wav"
                    aria-label={t("meeting.uploadAudio")}
                    data-meeting-upload="true"
                    disabled={!consentStep1 || locked}
                    onChange={onFileChange}
                  />
                </label>
                {meetingId ? (
                  <button
                    type="button"
                    className="btn line"
                    data-meeting-delete-now="true"
                    disabled={locked}
                    onClick={() => void deleteNow()}
                  >
                    {deleting ? t("meeting.deleting") : t("meeting.deleteNow")}
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          {phase === "requesting" ? (
            <div className="meeting-actions">
              <button
                type="button"
                className="btn line"
                data-meeting-cancel="true"
                disabled={locked}
                onClick={() => void cancelActive()}
              >
                {t("meeting.cancel")}
              </button>
              {showDelete ? (
                <button
                  type="button"
                  className="btn line"
                  data-meeting-delete-now="true"
                  disabled={locked}
                  onClick={() => void deleteNow()}
                >
                  {deleting ? t("meeting.deleting") : t("meeting.deleteNow")}
                </button>
              ) : null}
            </div>
          ) : null}

          {phase === "upload_error" ? (
            <div className="meeting-upload-error" data-meeting-upload-error="true">
              <div className="meeting-actions">
                {pendingFinalizeDurationRef.current !== null && meetingId ? (
                  <button
                    type="button"
                    className="btn pri"
                    data-meeting-retry-upload="true"
                    disabled={locked}
                    onClick={async () => {
                      const id = meetingIdRef.current;
                      const duration = pendingFinalizeDurationRef.current;
                      if (!id || duration === null) return;
                      const gen = ++generationRef.current;
                      uploadFailedRef.current = false;
                      updatePhase("uploading");
                      setError("");
                      setWarning("");
                      startTimer(gen);
                      if (queueRef.current.length > 0) await ensureUpload(gen, id);
                      if (
                        gen !== generationRef.current ||
                        !mountedRef.current ||
                        uploadFailedRef.current
                      )
                        return;
                      await finalizeRecording(gen, id, duration);
                    }}
                  >
                    {t("meeting.uploadRetry")}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn line"
                  data-meeting-cancel="true"
                  disabled={locked}
                  onClick={() => void cancelActive()}
                >
                  {t("meeting.cancel")}
                </button>
                {showDelete ? (
                  <button
                    type="button"
                    className="btn line"
                    data-meeting-delete-now="true"
                    disabled={locked}
                    onClick={() => void deleteNow()}
                  >
                    {deleting ? t("meeting.deleting") : t("meeting.deleteNow")}
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          {requesting ? (
            <p className="meeting-status" role="status">
              {t("meeting.requestingMic")}
            </p>
          ) : null}
          {recording ? (
            <p className="meeting-status" role="status">
              {t("meeting.recording")}
            </p>
          ) : null}
          {uploadingPhase ? (
            <p className="meeting-status" role="status">
              {phase === "finalizing" ? t("meeting.finalizing") : t("meeting.uploading")}
            </p>
          ) : null}
          {requesting || recording || uploadingPhase || phase === "upload_error" ? (
            <div className="meeting-progress">
              <p className="meeting-status" data-meeting-bytes="true">
                {t("meeting.bytesProgress", { uploaded: uploadedBytes, total: totalBytes })}
              </p>
              <p className="meeting-status" data-meeting-backlog="true">
                {t("meeting.backlogProgress", { parts: backlogParts, bytes: backlogBytes })}
              </p>
            </div>
          ) : null}
          {recording || uploadingPhase ? (
            <div className="meeting-actions">
              {recording ? (
                <button
                  type="button"
                  className="btn pri"
                  data-meeting-stop="true"
                  disabled={locked}
                  onClick={stopCapture}
                >
                  {t("meeting.stop")}
                </button>
              ) : null}
              <button
                type="button"
                className="btn line"
                data-meeting-cancel="true"
                disabled={locked}
                onClick={() => void cancelActive()}
              >
                {t("meeting.cancel")}
              </button>
              {showDelete ? (
                <button
                  type="button"
                  className="btn line"
                  data-meeting-delete-now="true"
                  disabled={locked}
                  onClick={() => void deleteNow()}
                >
                  {deleting ? t("meeting.deleting") : t("meeting.deleteNow")}
                </button>
              ) : null}
            </div>
          ) : null}

          {showRecovery ? (
            <div className="meeting-recovery" data-meeting-recovery="true">
              <p className="meeting-disclosure">
                {t(error ? "meeting.dismissWarning" : "meeting.recoveryNotice")}
              </p>
              {status ? (
                <p className="meeting-status" role="status">
                  {t(
                    status.state === "outcome_unknown"
                      ? "meeting.stateOutcomeUnknown"
                      : (`meeting.state${status.state.charAt(0).toUpperCase()}${status.state.slice(1)}` as never),
                  )}
                  {status.total_bytes > 0
                    ? ` · ${t("meeting.bytesProgress", {
                        uploaded: uploadedBytes,
                        total: status.total_bytes,
                      })}`
                    : ""}
                </p>
              ) : null}
              <div className="meeting-actions">
                {recoveryCanFinalize ? (
                  <button
                    type="button"
                    className="btn pri"
                    data-meeting-finalize-recovery="true"
                    disabled={locked}
                    onClick={() => void finalizeRecovered()}
                  >
                    {t("meeting.finalizeRecovery")}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn line"
                  data-meeting-refresh="true"
                  disabled={refreshing || deleting}
                  onClick={retryRecover}
                >
                  {t("meeting.refreshStatus")}
                </button>
                {error && meetingId ? (
                  <button
                    type="button"
                    className="btn line"
                    data-meeting-dismiss="true"
                    disabled={locked || refreshing}
                    onClick={() => {
                      try {
                        if (sessionStorage.getItem(currentKey) === meetingId)
                          sessionStorage.removeItem(currentKey);
                      } catch {
                        setError(t("meeting.dismissFailed"));
                        return;
                      }
                      abortLocalActivity(true);
                      resetLocal();
                    }}
                  >
                    {t("meeting.dismissReference")}
                  </button>
                ) : null}
                {showDelete ? (
                  <button
                    type="button"
                    className="btn line"
                    data-meeting-delete-now="true"
                    disabled={deleting}
                    onClick={() => void deleteNow()}
                  >
                    {deleting ? t("meeting.deleting") : t("meeting.deleteNow")}
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          {phase === "sealed" && status?.state === "sealed" ? (
            <div className="meeting-sealed" data-meeting-sealed="true">
              <p className="meeting-status" role="status">
                {t("meeting.sealedSummary", {
                  bytes: status.total_bytes,
                  duration: formatClock(status.duration_ms),
                })}
              </p>
              <p className="meeting-status" data-meeting-binding="true">
                {t("meeting.consentStep2Bound", {
                  manifest: manifest.slice(0, 12),
                  config: configVersion,
                })}
              </p>
              <label className="meeting-consent">
                <input
                  type="checkbox"
                  checked={consentStep2}
                  disabled={locked}
                  data-meeting-provider-consent="true"
                  onChange={(e) => {
                    setConsentStep2(e.target.checked);
                    setError("");
                    setErrorCode("");
                  }}
                />
                <span>
                  {t("meeting.consentStep2", {
                    provider: providerLabel,
                    recipient: recipientLabel,
                  })}
                </span>
              </label>
              <div className="meeting-actions">
                <button
                  type="button"
                  className="btn pri"
                  data-meeting-transcribe="true"
                  disabled={!consentStep2 || locked}
                  onClick={() => void transcribe(false)}
                >
                  {t("meeting.transcribe")}
                </button>
                <button
                  type="button"
                  className="btn line"
                  data-meeting-cancel="true"
                  disabled={locked}
                  onClick={() => void cancelActive()}
                >
                  {t("meeting.cancel")}
                </button>
                {showDelete ? (
                  <button
                    type="button"
                    className="btn line"
                    data-meeting-delete-now="true"
                    disabled={locked}
                    onClick={() => void deleteNow()}
                  >
                    {deleting ? t("meeting.deleting") : t("meeting.deleteNow")}
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          {phase === "transcribing" ? (
            <div className="meeting-transcribing">
              <p className="meeting-status" role="status">
                {t("meeting.transcribing")}
              </p>
              {showDelete ? (
                <div className="meeting-actions">
                  <button
                    type="button"
                    className="btn line"
                    data-meeting-delete-now="true"
                    disabled={locked}
                    onClick={() => void deleteNow()}
                  >
                    {deleting ? t("meeting.deleting") : t("meeting.deleteNow")}
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}

          {phase === "queued" || phase === "processing" ? (
            <div className="meeting-processing">
              <p className="meeting-status" role="status" data-meeting-polling="true">
                {phase === "queued" ? t("meeting.stateQueued") : t("meeting.stateProcessing")}
              </p>
              <div className="meeting-actions">
                {showDelete ? (
                  <button
                    type="button"
                    className="btn line"
                    data-meeting-delete-now="true"
                    disabled={locked}
                    onClick={() => void deleteNow()}
                  >
                    {deleting ? t("meeting.deleting") : t("meeting.deleteNow")}
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          {phase === "outcome_unknown" ? (
            <div className="meeting-outcome-unknown" data-meeting-outcome-unknown="true">
              <p className="meeting-warning" role="alert">
                {t("meeting.outcomeUnknownWarning")}
              </p>
              <label className="meeting-consent">
                <input
                  type="checkbox"
                  checked={retryConsent}
                  disabled={locked}
                  data-meeting-retry-consent="true"
                  onChange={(e) => setRetryConsent(e.target.checked)}
                />
                <span>{t("meeting.retryConsentLabel")}</span>
              </label>
              <div className="meeting-actions">
                <button
                  type="button"
                  className="btn pri"
                  data-meeting-retry-transcribe="true"
                  disabled={!retryConsent || locked}
                  onClick={() => void transcribe(true)}
                >
                  {t("meeting.retryTranscription")}
                </button>
                {showDelete ? (
                  <button
                    type="button"
                    className="btn line"
                    data-meeting-delete-now="true"
                    disabled={locked}
                    onClick={() => void deleteNow()}
                  >
                    {deleting ? t("meeting.deleting") : t("meeting.deleteNow")}
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          {phase === "failed" || phase === "cancelled" || phase === "expired" ? (
            <div className="meeting-terminal">
              <p className="meeting-status" role="status">
                {phase === "failed"
                  ? t("meeting.failedMessage")
                  : phase === "cancelled"
                    ? t("meeting.cancelledMessage")
                    : t("meeting.expiredMessage")}
              </p>
              {status?.error_code && phase === "failed" && STATUS_ERROR_KEYS[status.error_code] ? (
                <p className="meeting-status" role="note">
                  {t(STATUS_ERROR_KEYS[status.error_code] as never)}
                </p>
              ) : null}
              <div className="meeting-actions">
                {showDelete ? (
                  <button
                    type="button"
                    className="btn line"
                    data-meeting-delete-now="true"
                    disabled={locked}
                    onClick={() => void deleteNow()}
                  >
                    {deleting ? t("meeting.deleting") : t("meeting.deleteNow")}
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          {phase === "ready" && !transcript && meetingId ? (
            <button
              type="button"
              className="btn line"
              data-meeting-delete-now="true"
              disabled={locked}
              onClick={() => void deleteNow()}
            >
              {t("meeting.deleteNow")}
            </button>
          ) : null}
          {phase === "ready" && transcript ? (
            <div className="meeting-review">
              <p className="meeting-status" role="status">
                {t("meeting.transcriptHeading")}
              </p>
              <p className="meeting-note">{t("meeting.speakerAttributionWarning")}</p>
              {status?.draft_expires_at ? (
                <p className="meeting-hint">
                  {t("meeting.draftExpiry", { when: status.draft_expires_at })}
                </p>
              ) : null}
              <div
                className="meeting-transcript"
                data-meeting-transcript="true"
                data-meeting-preview="true"
              >
                {transcript.segments.length === 0 ? (
                  <p className="meeting-status">{t("meeting.transcriptEmpty")}</p>
                ) : (
                  transcript.segments.map((segment, index) => {
                    const sid = String(segment.speaker_id);
                    const label =
                      labelsDraft[sid] ?? transcript.speaker_labels[sid] ?? defaultLabel(sid);
                    return (
                      <p
                        className="meeting-segment"
                        key={`${sid}:${segment.start_ms}:${index}`}
                        data-meeting-segment="true"
                        data-speaker-id={sid}
                      >
                        <span className="meeting-timestamp">[{formatClock(segment.start_ms)}]</span>{" "}
                        <b data-meeting-segment-label="true">{label}</b>{" "}
                        <span data-meeting-segment-text="true">{segment.text}</span>
                      </p>
                    );
                  })
                )}
              </div>

              <div className="meeting-labels">
                <p className="meeting-status">{t("meeting.labelsHeading")}</p>
                <div className="meeting-label-grid">
                  {speakerIds.map((sid) => (
                    <label className="meeting-label-field" key={sid}>
                      <span>{defaultLabel(sid)}</span>
                      <input
                        className="field"
                        value={
                          labelsDraft[sid] ?? transcript.speaker_labels[sid] ?? defaultLabel(sid)
                        }
                        maxLength={80}
                        disabled={labelBusy || locked}
                        placeholder={t("meeting.labelPlaceholder")}
                        aria-label={`${t("meeting.labelsHeading")} ${speakerNumber(sid)}`}
                        data-meeting-label-input={sid}
                        onChange={(e) => {
                          const value = e.target.value;
                          const next = { ...labelsDraftRef.current, [sid]: value };
                          labelsDraftRef.current = next;
                          setLabelsDraft(next);
                          labelDirtyRef.current = true;
                          setLabelSuccess("");
                          setLabelError("");
                        }}
                      />
                    </label>
                  ))}
                </div>
                <div className="meeting-actions">
                  <button
                    type="button"
                    className="btn line"
                    data-meeting-save-labels="true"
                    disabled={
                      labelBusy ||
                      locked ||
                      speakerIds.length === 0 ||
                      adoptionPreviewing ||
                      adoptionCommitting
                    }
                    onClick={() => void saveLabels()}
                  >
                    {labelBusy ? t("meeting.savingLabels") : t("meeting.saveLabels")}
                  </button>
                  <button
                    type="button"
                    className="btn line"
                    data-meeting-reload-labels="true"
                    disabled={
                      labelBusy || locked || !meetingId || adoptionPreviewing || adoptionCommitting
                    }
                    onClick={() => {
                      if (labelBusy || locked || adoptionPreviewing || adoptionCommitting) return;
                      if (meetingIdRef.current) {
                        setRefreshing(true);
                        void recoverStatus(meetingIdRef.current).finally(() => {
                          if (mountedRef.current) setRefreshing(false);
                        });
                      }
                    }}
                  >
                    {t("meeting.labelsReload")}
                  </button>
                </div>
                {labelError ? (
                  <p className="meeting-error" role="alert" data-meeting-label-error="true">
                    {labelError}
                  </p>
                ) : null}
                {labelSuccess ? (
                  <p className="meeting-success" role="status">
                    {labelSuccess}
                  </p>
                ) : null}
              </div>

              <div
                className="meeting-adopt"
                data-meeting-adopt="true"
                data-meeting-adopt-mode={adoptionMode ?? ""}
                data-meeting-adopt-unavailable={adoptionUnavailable ? "true" : "false"}
                data-meeting-adopt-expired={adoptionExpired ? "true" : "false"}
                data-meeting-adopt-uncertain-state={adoptionUncertain ? "true" : "false"}
                data-meeting-adopt-uncertain-mode={adoptionUncertain ? adoptionUncertainMode : ""}
                data-meeting-adopt-contradictory={adoptionContradictory ? "true" : "false"}
                data-meeting-adopt-blocked-code={adoptionErrorCode || undefined}
              >
                <p className="meeting-status" role="status" data-meeting-adopt-status="true">
                  {adoptionStatusText}
                </p>
                {adoptionRefreshWarning ? (
                  <p
                    className="meeting-warning"
                    role="alert"
                    data-meeting-adopt-refresh-warning="true"
                  >
                    {adoptionRefreshWarning}
                  </p>
                ) : null}
                <p className="meeting-hint">{t("meeting.adoptDescription")}</p>
                {adoptionGateReady &&
                !adoptionDisabled &&
                adoptionAppendEditorBlocked &&
                !adoptionError &&
                !adoptionPreview ? (
                  <p
                    className="meeting-hint"
                    role="status"
                    data-meeting-adopt-editor-blocked="true"
                  >
                    {t(
                      (editorComposing
                        ? "meeting.adoptBlockedComposing"
                        : "meeting.adoptBlockedDraft") as never,
                    )}
                  </p>
                ) : null}
                <div className="meeting-actions">
                  <button
                    type="button"
                    className="btn line"
                    data-meeting-adopt-append="true"
                    aria-pressed={adoptionMode === "append" && adoptionOpen ? "true" : "false"}
                    aria-busy={adoptionPreviewing && adoptionMode === "append"}
                    disabled={adoptionDisabled || adoptionAppendEditorBlocked}
                    onClick={(event) => {
                      adoptionTriggerRef.current = event.currentTarget;
                      void previewAdoption("append");
                    }}
                  >
                    {t("meeting.appendToNote")}
                  </button>
                  <button
                    type="button"
                    className="btn line"
                    data-meeting-adopt-create="true"
                    aria-pressed={adoptionMode === "create" && adoptionOpen ? "true" : "false"}
                    aria-busy={adoptionPreviewing && adoptionMode === "create"}
                    disabled={adoptionDisabled}
                    onClick={(event) => {
                      adoptionTriggerRef.current = event.currentTarget;
                      void previewAdoption("create");
                    }}
                  >
                    {t("meeting.createNewNote")}
                  </button>
                  {showDelete ? (
                    <button
                      type="button"
                      className="btn line"
                      data-meeting-delete-now="true"
                      disabled={deleting || locked}
                      onClick={() => void deleteNow()}
                    >
                      {deleting ? t("meeting.deleting") : t("meeting.deleteNow")}
                    </button>
                  ) : null}
                </div>
                <label className="meeting-adopt-title">
                  <span>{t("meeting.adoptNewNoteTitleLabel")}</span>
                  <input
                    className="field"
                    type="text"
                    value={adoptionTitle}
                    maxLength={180}
                    disabled={adoptionDisabled}
                    data-meeting-adopt-title="true"
                    onChange={(event) => {
                      const next = event.target.value;
                      setAdoptionTitle(next);
                      const preview = adoptionPreviewRef.current;
                      if (
                        preview &&
                        preview.mode === "create" &&
                        adoptionTitleValue(next) !== preview.title
                      ) {
                        clearAdoptionPreview();
                        setAdoptionError(t("meeting.adoptStale"));
                        setAdoptionErrorCode("meeting_revision_conflict");
                        setAdoptionOpen(true);
                      }
                    }}
                  />
                  <small>{t("meeting.adoptNewNoteTitleHint")}</small>
                </label>
                {adoptionError && !adoptionUncertain ? (
                  <p
                    className="meeting-error"
                    role="alert"
                    data-meeting-adopt-error="true"
                    data-meeting-adopt-code={adoptionErrorCode || undefined}
                  >
                    {adoptionError}
                  </p>
                ) : null}
                {adoptionUncertain ? (
                  <div
                    className="meeting-adopt-uncertain"
                    role="alert"
                    data-meeting-adopt-uncertain="true"
                    data-meeting-adopt-uncertain-mode={adoptionUncertainMode}
                    data-meeting-adopt-error="true"
                    data-meeting-adopt-code={adoptionErrorCode || "meeting_commit_uncertain"}
                  >
                    <b>{t("meeting.adoptUncertainHeading")}</b>
                    <p className="meeting-warning" data-meeting-adopt-uncertain-warning="true">
                      {t(adoptionUncertainMessageKey(adoptionUncertainMode) as never)}
                    </p>
                    <button
                      type="button"
                      className="btn line"
                      data-meeting-adopt-recheck="true"
                      disabled={adoptionCommitting}
                      onClick={recheckAdoption}
                    >
                      {t(adoptionUncertainRecheckKey(adoptionUncertainMode) as never)}
                    </button>
                  </div>
                ) : null}
                {adoptionOpen ? (
                  <section
                    className="meeting-adopt-sheet"
                    role="dialog"
                    aria-modal="false"
                    aria-label={t("meeting.adoptPreviewHeading")}
                    tabIndex={-1}
                    ref={adoptionSheetRef}
                    data-meeting-adopt-sheet="true"
                    data-meeting-adopt-sheet-state={
                      adoptionPreviewing
                        ? "loading"
                        : adoptionPreview
                          ? "ready"
                          : adoptionUncertain
                            ? "uncertain"
                            : adoptionError
                              ? "error"
                              : "empty"
                    }
                  >
                    <div className="meeting-adopt-sheet-head">
                      <b>{t("meeting.adoptPreviewHeading")}</b>
                      <button
                        type="button"
                        className="btn line"
                        data-meeting-adopt-cancel="true"
                        disabled={adoptionCommitting}
                        onClick={cancelAdoptionPreview}
                      >
                        {t("meeting.adoptPreviewCancel")}
                      </button>
                    </div>
                    {adoptionPreviewing ? (
                      <p className="meeting-status" role="status" data-meeting-adopt-loading="true">
                        {t("meeting.adoptPreviewPending")}
                      </p>
                    ) : null}
                    {!adoptionPreviewing && !adoptionPreview ? (
                      <p
                        className={adoptionError ? "meeting-error" : "meeting-hint"}
                        role={adoptionError ? "alert" : undefined}
                      >
                        {adoptionError || t("meeting.adoptIntroStatus")}
                      </p>
                    ) : null}
                    {adoptionPreview ? (
                      <>
                        <p
                          className="meeting-status"
                          data-meeting-adopt-target="true"
                          data-meeting-adopt-target-mode={adoptionPreview.mode}
                          data-meeting-adopt-target-note={adoptionPreview.target_note_id ?? ""}
                          data-meeting-adopt-expected-note-revision={
                            adoptionPreview.expected_note_revision === null
                              ? ""
                              : String(adoptionPreview.expected_note_revision)
                          }
                          data-meeting-adopt-recording-revision={String(
                            adoptionPreview.recording_revision,
                          )}
                        >
                          {adoptionPreview.mode === "append"
                            ? t("meeting.adoptTargetAppend", {
                                note: adoptionPreview.target_note_id ?? noteId ?? "",
                                revision: adoptionPreview.expected_note_revision ?? "",
                              })
                            : t("meeting.adoptTargetCreate", { title: adoptionPreview.title })}
                        </p>
                        <p className="meeting-hint" data-meeting-adopt-recording-binding="true">
                          {t("meeting.adoptRecordingBinding", {
                            recording: adoptionPreview.recording_id,
                            revision: adoptionPreview.recording_revision,
                          })}
                        </p>
                        <section
                          className="meeting-adopt-audience"
                          aria-label={t("meeting.adoptAudienceHeading")}
                          data-meeting-adopt-audience="true"
                          data-meeting-adopt-audience-digest={adoptionPreview.audience_digest}
                          data-meeting-adopt-target-readers={String(adoptionPreview.target_readers)}
                          data-meeting-adopt-restricted={String(adoptionPreview.restricted)}
                          data-meeting-adopt-public-read={String(adoptionPreview.public_read)}
                          data-meeting-adopt-share-links={String(adoptionPreview.has_share_links)}
                          data-meeting-adopt-direct-shares={String(
                            adoptionPreview.has_direct_shares,
                          )}
                          data-meeting-adopt-grants={String(adoptionPreview.has_grants)}
                          data-meeting-adopt-collaborative={String(adoptionPreview.collaborative)}
                        >
                          <b>{t("meeting.adoptAudienceHeading")}</b>
                          <p data-meeting-adopt-readers="true">
                            {t("meeting.adoptAudienceReaders", {
                              count: adoptionPreview.target_readers,
                            })}
                          </p>
                          <p className="meeting-hint">
                            {t("meeting.adoptAudienceWorkspaceWarning")}
                          </p>
                          <dl className="meeting-adopt-flags">
                            <div>
                              <dt>{t("meeting.adoptFlagRestricted")}</dt>
                              <dd data-meeting-adopt-flag="restricted">
                                {adoptionPreview.restricted
                                  ? t("meeting.adoptYes")
                                  : t("meeting.adoptNo")}
                              </dd>
                            </div>
                            <div>
                              <dt>{t("meeting.adoptFlagPublicRead")}</dt>
                              <dd data-meeting-adopt-flag="public_read">
                                {adoptionPreview.public_read
                                  ? t("meeting.adoptYes")
                                  : t("meeting.adoptNo")}
                              </dd>
                            </div>
                            <div>
                              <dt>{t("meeting.adoptFlagShareLinks")}</dt>
                              <dd data-meeting-adopt-flag="has_share_links">
                                {adoptionPreview.has_share_links
                                  ? t("meeting.adoptYes")
                                  : t("meeting.adoptNo")}
                              </dd>
                            </div>
                            <div>
                              <dt>{t("meeting.adoptFlagDirectShares")}</dt>
                              <dd data-meeting-adopt-flag="has_direct_shares">
                                {adoptionPreview.has_direct_shares
                                  ? t("meeting.adoptYes")
                                  : t("meeting.adoptNo")}
                              </dd>
                            </div>
                            <div>
                              <dt>{t("meeting.adoptFlagGrants")}</dt>
                              <dd data-meeting-adopt-flag="has_grants">
                                {adoptionPreview.has_grants
                                  ? t("meeting.adoptYes")
                                  : t("meeting.adoptNo")}
                              </dd>
                            </div>
                            <div>
                              <dt>{t("meeting.adoptFlagCollaborative")}</dt>
                              <dd data-meeting-adopt-flag="collaborative">
                                {adoptionPreview.collaborative
                                  ? t("meeting.adoptYes")
                                  : t("meeting.adoptNo")}
                              </dd>
                            </div>
                          </dl>
                          {adoptionPreview.public_read ? (
                            <p
                              className="meeting-warning"
                              role="alert"
                              data-meeting-adopt-warning="public_read"
                            >
                              {t("meeting.adoptWarningPublicRead")}
                            </p>
                          ) : null}
                          {adoptionPreview.has_share_links ? (
                            <p
                              className="meeting-warning"
                              role="alert"
                              data-meeting-adopt-warning="has_share_links"
                            >
                              {t("meeting.adoptWarningShareLinks")}
                            </p>
                          ) : null}
                          {adoptionPreview.has_direct_shares ? (
                            <p
                              className="meeting-warning"
                              role="alert"
                              data-meeting-adopt-warning="has_direct_shares"
                            >
                              {t("meeting.adoptWarningDirectShares")}
                            </p>
                          ) : null}
                          {adoptionPreview.has_grants ? (
                            <p className="meeting-note" data-meeting-adopt-warning="has_grants">
                              {t("meeting.adoptWarningGrants")}
                            </p>
                          ) : null}
                          {!adoptionPreview.restricted ? (
                            <p
                              className="meeting-warning"
                              role="alert"
                              data-meeting-adopt-warning="not_restricted"
                            >
                              {t("meeting.adoptWarningNotRestricted")}
                            </p>
                          ) : null}
                          {adoptionPreview.collaborative ? (
                            <p
                              className="meeting-warning"
                              role="alert"
                              data-meeting-adopt-warning="collaborative"
                            >
                              {t("meeting.adoptWarningCollaborative")}
                            </p>
                          ) : null}
                          {adoptionBroad ? (
                            <p
                              className="meeting-warning"
                              role="alert"
                              data-meeting-adopt-broad-warning="true"
                            >
                              {t("meeting.adoptWarningBroad")}
                            </p>
                          ) : null}
                          <p className="meeting-hint" data-meeting-adopt-mcp-note="true">
                            {t("meeting.adoptMcpDelegationNote")}
                          </p>
                        </section>
                        <div className="meeting-adopt-preview">
                          <b>{t("meeting.adoptPreviewMarkdownHeading")}</b>
                          <pre data-meeting-adopt-markdown="true">{adoptionPreview.markdown}</pre>
                        </div>
                        <p
                          className="meeting-hint"
                          data-meeting-adopt-rendered-sha={adoptionPreview.rendered_sha256}
                        >
                          {t("meeting.adoptRenderedLabel")}:{" "}
                          <code>{adoptionPreview.rendered_sha256}</code>
                        </p>
                        <p
                          className="meeting-adopt-digest"
                          data-meeting-adopt-digest={adoptionPreview.proposal_digest}
                          data-meeting-adopt-proposal-digest={adoptionPreview.proposal_digest}
                        >
                          <span>{t("meeting.adoptDigestLabel")}</span>{" "}
                          <code>{adoptionPreview.proposal_digest}</code>
                        </p>
                        <p
                          className="meeting-adopt-digest"
                          data-meeting-adopt-audience-digest-code={adoptionPreview.audience_digest}
                        >
                          <span>{t("meeting.adoptAudienceDigestLabel")}</span>{" "}
                          <code>{adoptionPreview.audience_digest}</code>
                        </p>
                        {adoptionContradictory ? (
                          <p
                            className="meeting-warning"
                            role="alert"
                            data-meeting-adopt-contradictory="true"
                          >
                            {t("meeting.adoptContradictoryPreview")}
                          </p>
                        ) : null}
                        {adoptionStalePreview ? (
                          <p
                            className="meeting-warning"
                            role="alert"
                            data-meeting-adopt-stale="true"
                          >
                            {t("meeting.adoptStale")}
                          </p>
                        ) : null}
                        <label className="meeting-consent">
                          <input
                            type="checkbox"
                            checked={adoptionConfirmed}
                            disabled={
                              adoptionDisabled || adoptionStalePreview || adoptionContradictory
                            }
                            data-meeting-adopt-confirm-checkbox="true"
                            onChange={(event) => {
                              setAdoptionConfirmed(event.target.checked);
                              setAdoptionError("");
                              setAdoptionErrorCode("");
                            }}
                          />
                          <span>
                            {t("meeting.adoptConfirmCheckbox", {
                              digest: adoptionPreview.proposal_digest,
                            })}
                          </span>
                        </label>
                        <div className="meeting-actions">
                          <button
                            type="button"
                            className="btn pri"
                            data-meeting-adopt-confirm="true"
                            disabled={!canConfirmAdoption}
                            onClick={() => void commitAdoption()}
                          >
                            {adoptionCommitting
                              ? t("meeting.adopting")
                              : t("meeting.adoptConfirmButton")}
                          </button>
                        </div>
                      </>
                    ) : null}
                  </section>
                ) : null}
              </div>
            </div>
          ) : null}

          {warning ? (
            <p className="meeting-warning" role="status" data-meeting-warning="true">
              {warning}
            </p>
          ) : null}
          {error ? (
            <p
              className="meeting-error"
              role="alert"
              data-meeting-error="true"
              data-meeting-error-code={displayErrorCode}
            >
              {error}
            </p>
          ) : null}
          {notice ? (
            <p className="meeting-success" role="status" data-meeting-notice="true">
              {notice}
            </p>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
