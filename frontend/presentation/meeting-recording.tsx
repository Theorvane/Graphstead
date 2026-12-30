import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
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

const draftIds = new Map<string, string>();

export interface MeetingAdoptionResult {
  ok: boolean;
  code?: string;
}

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
  onAdopt: (markdown: string, mode: "append" | "create") => Promise<MeetingAdoptionResult>;
  onNotify: (msg: string) => void;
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

const ADOPT_ERROR_KEYS: Record<string, string> = {
  dirty: "meeting.adoptBlockedDraft",
  unsaved: "meeting.adoptBlockedDraft",
  composing: "meeting.adoptBlockedDraft",
  revision: "meeting.adoptBlockedRevision",
  eligibility: "meeting.adoptBlockedEligibility",
  collaborative: "meeting.adoptBlockedEligibility",
  permission: "meeting.adoptBlockedPermission",
  tooLarge: "meeting.adoptTooLarge",
  uncertain: "meeting.adoptUncertain",
  scope: "meeting.adoptBlockedScope",
  empty: "meeting.transcriptEmpty",
  failed: "meeting.adoptFailed",
};

class StoppedError extends Error {}
class UncertainError extends Error {}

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
  if (isRecord(value.speaker_labels)) {
    for (const [key, entry] of Object.entries(value.speaker_labels)) {
      if (typeof entry === "string") labels[key] = entry;
    }
  }
  return {
    segments,
    speaker_labels: labels,
    draft_expires_at: typeof value.draft_expires_at === "string" ? value.draft_expires_at : "",
  };
}

function normalizeRecording(value: unknown): MeetingRecording | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.id !== "string" ||
    typeof value.state !== "string" ||
    typeof value.format !== "string" ||
    typeof value.diarize !== "boolean" ||
    !finiteNumber(value.total_bytes) ||
    !finiteNumber(value.duration_ms) ||
    !finiteNumber(value.revision) ||
    !finiteNumber(value.config_version) ||
    typeof value.manifest_sha256 !== "string" ||
    typeof value.expires_at !== "string" ||
    typeof value.draft_expires_at !== "string" ||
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
    note_id: typeof value.note_id === "string" ? value.note_id : "",
    state: value.state as MeetingState,
    format,
    diarize: value.diarize,
    total_bytes: value.total_bytes,
    duration_ms: value.duration_ms,
    revision: value.revision,
    config_version: value.config_version,
    consent_version: finiteNumber(value.consent_version) ? value.consent_version : 1,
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
  const parts = Array.isArray(value.acknowledged_parts)
    ? value.acknowledged_parts.filter(
        (item): item is number => Number.isInteger(item) && (item as number) >= 0,
      )
    : [];
  const ranges = Array.isArray(value.acknowledged_ranges)
    ? value.acknowledged_ranges.filter(
        (item): item is number[] =>
          Array.isArray(item) &&
          item.length === 2 &&
          Number.isInteger(item[0]) &&
          Number.isInteger(item[1]),
      )
    : [];
  return {
    ...base,
    acknowledged_parts: parts,
    acknowledged_ranges: ranges,
    transcript: value.transcript === null ? null : normalizeTranscript(value.transcript),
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

function formatTimestamp(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const seconds = total % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function escapeMarkdown(value: string): string {
  return value.replace(/[!-/:-@[-`{-~]/g, "\\$&");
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

function draftKey(workspaceId: string, noteId: string): string {
  return `${workspaceId}:${noteId}`;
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
  onAdopt,
  onNotify,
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
  const [adopting, setAdopting] = useState(false);
  const [adoptMessage, setAdoptMessage] = useState("");
  const [adoptFailed, setAdoptFailed] = useState(false);
  const [error, setError] = useState("");
  const [errorCode, setErrorCode] = useState("");
  const [warning, setWarning] = useState("");
  const [notice, setNotice] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const mountedRef = useRef(true);
  const generationRef = useRef(0);
  const phaseRef = useRef<LocalPhase>("idle");
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const timerRef = useRef<number | undefined>(undefined);
  const startedAtRef = useRef(0);
  const finishingRef = useRef(false);
  const capTriggeredRef = useRef("");
  const mimeRef = useRef("audio/webm");
  const formatRef = useRef<MeetingFormat>("webm");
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
  const keyScopeRef = useRef("");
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

  const maxMinutes = Math.max(1, Math.round(maxDurationMs / 60000));
  const maxMib = Math.max(1, Math.round(maxTotalBytes / (1024 * 1024)));
  const partMib = Math.max(1, Math.round((maxPartBytes / (1024 * 1024)) * 10) / 10);
  const currentKey = workspaceId && noteId ? draftKey(workspaceId, noteId) : "";
  keyScopeRef.current = currentKey;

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

  function resetLocal(clearMessages = true) {
    statusRef.current = null;
    setStatus(null);
    meetingIdRef.current = null;
    setMeetingId(null);
    updatePhase("idle");
    resetProgress();
    consentBindingRef.current = "";
    labelDirtyRef.current = false;
    labelsDraftRef.current = {};
    setLabelsDraft({});
    setLabelBusy(false);
    setLabelError("");
    setLabelSuccess("");
    setAdopting(false);
    setAdoptMessage("");
    setAdoptFailed(false);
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
    if (!meetingIdRef.current || (currentKey && !draftIds.has(currentKey))) {
      meetingIdRef.current = next.id;
      setMeetingId(next.id);
      if (currentKey) draftIds.set(currentKey, next.id);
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
      labelDirtyRef.current = false;
      syncLabelsFromStatus(next);
      updatePhase("ready");
      setElapsedMs(next.duration_ms);
      setConsentStep2(false);
      setRetryConsent(false);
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
    startedAtRef.current = Date.now();
    timerRef.current = window.setInterval(() => {
      if (gen !== generationRef.current || !mountedRef.current) return;
      const elapsed = Math.max(0, Date.now() - startedAtRef.current);
      setElapsedMs(elapsed);
      if (
        phaseRef.current === "recording" &&
        elapsed >= limitsRef.current.maxDurationMs &&
        !capTriggeredRef.current
      ) {
        capTriggeredRef.current = "duration";
        setWarning(t("meeting.stopReasonDuration", { minutes: maxMinutes }));
        void finishRecording(gen, "duration");
      }
    }, 150);
  }

  async function uploadPartWithRetry(
    id: string,
    ordinal: number,
    blob: Blob,
    gen: number,
  ): Promise<void> {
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
        if (res === null || !isPartAck(res) || res.ordinal !== ordinal || !res.acknowledged) {
          const freshRaw = await api<MeetingStatus | null>(
            `/meetings/${encodeURIComponent(id)}`,
          ).catch(() => null);
          if (gen !== generationRef.current) throw new StoppedError();
          const fresh = normalizeStatus(freshRaw);
          if (fresh && fresh.id === id) {
            statusRef.current = fresh;
            if (fresh.acknowledged_parts.includes(ordinal)) return;
          }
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
        if (mountedRef.current && gen === generationRef.current) {
          updatePhase("upload_error");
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
      void finishRecording(gen, "parts");
      return;
    }
    const ordinal = nextOrdinalRef.current;
    nextOrdinalRef.current += 1;
    queueRef.current.push({ ordinal, blob });
    publishProgress();
    void ensureUpload(gen, id);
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
    let allowed = blob;
    const remaining = limitsRef.current.maxTotalBytes - capturedBytesRef.current;
    if (remaining <= 0) {
      capTriggeredRef.current = "size";
      setWarning(t("meeting.stopReasonSize", { mib: maxMib }));
      void finishRecording(gen, "size");
      return;
    }
    if (blob.size > remaining) {
      allowed = blob.slice(0, remaining);
      capTriggeredRef.current = "size";
      setWarning(t("meeting.stopReasonSize", { mib: maxMib }));
    }
    if (allowed.size > 0) {
      capturedBytesRef.current += allowed.size;
      pendingChunksRef.current.push(allowed);
      pendingBytesRef.current += allowed.size;
      while (pendingBytesRef.current >= limitsRef.current.maxPartBytes) {
        const part = takeExactPending(limitsRef.current.maxPartBytes);
        enqueuePart(part, gen, id);
      }
      publishProgress();
    }
    if (capTriggeredRef.current === "size") {
      void finishRecording(gen, "size");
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
      void finishRecording(gen, "backpressure");
    }
  }

  async function finalizeRecording(gen: number, id: string, durationMs: number) {
    if (gen !== generationRef.current) return;
    updatePhase("finalizing");
    clearTimers();
    const clamped = Math.min(
      limitsRef.current.maxDurationMs,
      Math.max(1, Math.round(durationMs || 1)),
    );
    try {
      const res = await api<MeetingRecording | null>(
        `/meetings/${encodeURIComponent(id)}/finalize`,
        {
          method: "POST",
          headers: { "X-Meeting-Duration-Ms": String(clamped) },
          body: { duration_ms: clamped },
        },
      );
      if (gen !== generationRef.current || !mountedRef.current) return;
      const rec = normalizeRecording(res);
      if (!rec || rec.id !== id) {
        const freshRaw = await api<MeetingStatus | null>(
          `/meetings/${encodeURIComponent(id)}`,
        ).catch(() => null);
        if (gen !== generationRef.current || !mountedRef.current) return;
        const fresh = normalizeStatus(freshRaw);
        if (fresh && fresh.id === id && fresh.state === "sealed") {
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

  async function finishRecording(gen: number, reason: string) {
    if (gen !== generationRef.current) return;
    if (finishingRef.current) return;
    finishingRef.current = true;
    clearTimers();
    const id = meetingIdRef.current;
    if (!id) return;
    const recorder = recorderRef.current;
    const started = startedAtRef.current || Date.now();
    const complete = () => {
      const finish = async () => {
        if (gen !== generationRef.current || !mountedRef.current) return;
        flushPending(gen, id);
        publishProgress();
        if (uploadFailedRef.current) return;
        updatePhase("uploading");
        const duration =
          reason === "duration"
            ? limitsRef.current.maxDurationMs
            : Math.max(1, Date.now() - started);
        pendingFinalizeDurationRef.current = duration;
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
      void finish();
    };
    if (!recorder || recorder.state === "inactive") {
      stopStreamTracks();
      recorderRef.current = null;
      detachRecorder(recorder);
      complete();
      return;
    }
    recorder.onstop = () => {
      if (recorderRef.current === recorder) recorderRef.current = null;
      detachRecorder(recorder);
      stopStreamTracks();
      if (gen !== generationRef.current || !mountedRef.current) return;
      complete();
    };
    try {
      recorder.stop();
    } catch {
      recorderRef.current = null;
      detachRecorder(recorder);
      stopStreamTracks();
      complete();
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
    if (gen !== generationRef.current) {
      const orphan = normalizeRecording(res);
      if (orphan?.id) {
        void api(`/meetings/${encodeURIComponent(orphan.id)}`, { method: "DELETE" }).catch(
          () => {},
        );
      }
      throw new StoppedError();
    }
    const rec = normalizeRecording(res);
    if (!rec) throw new UncertainError();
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
    if (currentKey) draftIds.set(currentKey, rec.id);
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
    setAdoptMessage("");
    setAdoptFailed(false);
    setConsentStep2(false);
    setRetryConsent(false);
    setLabelError("");
    setLabelSuccess("");
    updatePhase("requesting");
    mimeRef.current = normalizeMime(candidate);
    formatRef.current = format;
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
          if (phaseRef.current === "recording") {
            setWarning(t("meeting.micEnded"));
            void finishRecording(gen, "track_ended");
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
      if (gen !== generationRef.current || !mountedRef.current) {
        stopStreamTracks();
        void api(`/meetings/${encodeURIComponent(rec.id)}`, { method: "DELETE" }).catch(() => {});
        return;
      }
      let recorder: MediaRecorder;
      try {
        recorder = new MediaRecorder(stream, { mimeType: candidate });
      } catch {
        streamRef.current = stream;
        stopStreamTracks();
        if (currentKey) draftIds.delete(currentKey);
        void api(`/meetings/${encodeURIComponent(rec.id)}`, { method: "DELETE" }).catch(() => {});
        updatePhase("idle");
        setError(t("meeting.unsupported"));
        setErrorCode("meeting_unsupported");
        return;
      }
      adoptDraft(rec);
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
          if (currentKey) draftIds.delete(currentKey);
          void api(`/meetings/${encodeURIComponent(rec.id)}`, { method: "DELETE" }).catch(() => {});
          updatePhase("idle");
          setError(t("meeting.unsupported"));
          setErrorCode("meeting_unsupported");
          return;
        }
        startedAtRef.current = Date.now();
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

  async function probeFileDuration(file: File): Promise<number> {
    if (typeof Audio === "undefined") return 1;
    const url = URL.createObjectURL(file);
    try {
      return await new Promise<number>((resolve) => {
        const audio = new Audio();
        let settled = false;
        const finish = (value: number) => {
          if (settled) return;
          settled = true;
          audio.src = "";
          resolve(value);
        };
        const timer = window.setTimeout(() => finish(1), 1200);
        audio.preload = "metadata";
        audio.onloadedmetadata = () => {
          window.clearTimeout(timer);
          const duration = audio.duration;
          if (Number.isFinite(duration) && duration > 0) {
            finish(
              Math.max(1, Math.min(limitsRef.current.maxDurationMs, Math.round(duration * 1000))),
            );
          } else finish(1);
        };
        audio.onerror = () => {
          window.clearTimeout(timer);
          finish(1);
        };
        audio.src = url;
      });
    } catch {
      return 1;
    } finally {
      URL.revokeObjectURL(url);
    }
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
    setAdoptMessage("");
    setAdoptFailed(false);
    setConsentStep2(false);
    setRetryConsent(false);
    setLabelError("");
    setLabelSuccess("");
    updatePhase("requesting");
    mimeRef.current = format === "webm" ? "audio/webm" : `audio/${format}`;
    formatRef.current = format;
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
    if (gen !== generationRef.current || !mountedRef.current) {
      void api(`/meetings/${encodeURIComponent(rec.id)}`, { method: "DELETE" }).catch(() => {});
      return;
    }
    adoptDraft(rec);
    updatePhase("uploading");
    startTimer(gen);
    const durationPromise = probeFileDuration(file);
    try {
      const partBytes = limitsRef.current.maxPartBytes;
      let offset = 0;
      let ordinal = 0;
      while (offset < file.size) {
        if (gen !== generationRef.current) throw new StoppedError();
        const end = Math.min(file.size, offset + partBytes);
        const slice = file.slice(offset, end, "application/octet-stream");
        const item = { ordinal, blob: slice };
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
      const duration = await durationPromise;
      if (gen !== generationRef.current) return;
      await finalizeRecording(gen, rec.id, duration);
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
      setWarning(t("meeting.uploadFailed"));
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
      void finishRecording(gen, "user");
    } else if (phaseRef.current === "requesting") {
      void cancelActive();
    }
  }

  async function cancelActive() {
    abortLocalActivity(true);
    const id = meetingIdRef.current;
    if (id) {
      if (currentKey) draftIds.delete(currentKey);
      try {
        await api(`/meetings/${encodeURIComponent(id)}`, { method: "DELETE" });
      } catch {}
    }
    if (!mountedRef.current) return;
    resetLocal(false);
    updatePhase("idle");
    setNotice("");
    setError("");
    setWarning("");
  }

  async function recoverStatus(id: string) {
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
      const next = normalizeStatus(raw);
      if (!next || next.id !== id) {
        setError(t("meeting.statusUncertain"));
        setErrorCode("meeting_status_uncertain");
        return;
      }
      if (next.total_bytes > 0) {
        capturedBytesRef.current = next.total_bytes;
        setTotalBytes(next.total_bytes);
      }
      applyServerStatus(next, gen);
      if (next.state === "queued" || next.state === "processing") startPolling(id, gen);
    } catch (err) {
      if (gen !== generationRef.current || !mountedRef.current) return;
      const status = apiStatus(err);
      if (status === 404 && apiDetail(err) !== "meetings_disabled") {
        if (currentKey) draftIds.delete(currentKey);
        resetLocal(false);
        return;
      }
      if (status === 403) {
        if (currentKey) draftIds.delete(currentKey);
        resetLocal(false);
        return;
      }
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
          const status = apiStatus(err);
          if (status === 404) {
            if (currentKey) draftIds.delete(currentKey);
            resetLocal(false);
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
        if (raw === null) {
          failures += 1;
          if (failures >= 3) {
            setError(t("meeting.statusUncertain"));
            setErrorCode("meeting_status_uncertain");
            return;
          }
          delay = Math.min(POLL_MAX_MS, Math.round(delay * 1.5));
          continue;
        }
        const next = normalizeStatus(raw);
        if (!next) {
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
    if (!current || !id || disabled || navigationPending) return;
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
      if (!rec || rec.id !== id) {
        const freshRaw = await api<MeetingStatus | null>(
          `/meetings/${encodeURIComponent(id)}`,
        ).catch(() => null);
        if (gen !== generationRef.current || !mountedRef.current) return;
        const fresh = normalizeStatus(freshRaw);
        if (fresh && fresh.id === id) {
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
        !finiteNumber(res.revision) ||
        !isRecord(res.speaker_labels)
      ) {
        const freshRaw = await api<MeetingStatus | null>(
          `/meetings/${encodeURIComponent(id)}`,
        ).catch(() => null);
        if (gen !== generationRef.current || !mountedRef.current) return;
        const fresh = normalizeStatus(freshRaw);
        if (fresh && fresh.id === id) {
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
        const fresh = normalizeStatus(freshRaw);
        if (fresh && fresh.id === id && fresh.transcript) {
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
        const fresh = normalizeStatus(freshRaw);
        if (fresh && fresh.id === id) applyServerStatus(fresh, gen);
        return;
      }
      setLabelError(errorText(err));
    } finally {
      if (mountedRef.current && gen === generationRef.current) setLabelBusy(false);
    }
  }

  function buildTranscriptMarkdown(): string {
    const current = statusRef.current;
    if (!current?.transcript) return "";
    const transcript = current.transcript;
    const ids = speakerIdsFor(transcript);
    const labels: Record<string, string> = { ...transcript.speaker_labels };
    for (const sid of ids) {
      const draft = labelsDraftRef.current[sid];
      if (draft && draft.trim()) labels[sid] = draft;
    }
    const lines: string[] = [];
    for (const segment of transcript.segments) {
      const sid = String(segment.speaker_id);
      const rawLabel = (labels[sid] || defaultLabel(sid)).replace(/[\r\n\t]+/g, " ").trim();
      const label = rawLabel || defaultLabel(sid);
      const rawText = String(segment.text)
        .replace(/[\u0000-\u001f\u007f]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      lines.push(
        `[${formatTimestamp(segment.start_ms)}] **${escapeMarkdown(label)}** ${escapeMarkdown(rawText)}`,
      );
    }
    return lines.join("\n");
  }

  async function adopt(mode: "append" | "create") {
    if (adopting || labelBusy) return;
    const markdown = buildTranscriptMarkdown();
    if (!markdown.trim()) {
      setAdoptFailed(true);
      setAdoptMessage(t("meeting.transcriptEmpty"));
      return;
    }
    setAdopting(true);
    setAdoptFailed(false);
    setAdoptMessage("");
    const gen = generationRef.current;
    try {
      const result = await onAdopt(markdown, mode);
      if (gen !== generationRef.current || !mountedRef.current) return;
      if (result.ok) {
        const message = t(mode === "append" ? "meeting.adoptedAppend" : "meeting.adoptedCreate");
        setAdoptMessage(message);
        setAdoptFailed(false);
        onNotify(message);
      } else {
        const key = ADOPT_ERROR_KEYS[result.code || ""] || "meeting.adoptFailed";
        setAdoptMessage(t(key as never));
        setAdoptFailed(true);
      }
    } catch {
      if (gen === generationRef.current && mountedRef.current) {
        setAdoptMessage(t("meeting.adoptFailed"));
        setAdoptFailed(true);
      }
    } finally {
      if (mountedRef.current && gen === generationRef.current) setAdopting(false);
    }
  }

  async function deleteNow() {
    const id = meetingIdRef.current;
    if (!id || deleting) return;
    const gen = ++generationRef.current;
    abortLocalActivity(false);
    generationRef.current = gen;
    setDeleting(true);
    setError("");
    setErrorCode("");
    setWarning("");
    setNotice("");
    setAdoptMessage("");
    const audioResult = await (async () => {
      try {
        const res = await api<unknown>(`/meetings/${encodeURIComponent(id)}/audio`, {
          method: "DELETE",
        });
        if (res === null || !isRecord(res) || res.audio_deleted !== true) return "uncertain";
        return "ok";
      } catch (err) {
        if (apiStatus(err) === 404) return "missing";
        return "failed";
      }
    })();
    const draftResult = await (async () => {
      try {
        const res = await api<unknown>(`/meetings/${encodeURIComponent(id)}`, {
          method: "DELETE",
        });
        if (res === null || !isRecord(res) || res.ok !== true) return "uncertain";
        return "ok";
      } catch (err) {
        if (apiStatus(err) === 404) return "missing";
        return "failed";
      }
    })();
    if (gen !== generationRef.current || !mountedRef.current) return;
    let draftGone = draftResult === "ok" || draftResult === "missing";
    if (!draftGone || audioResult === "uncertain") {
      let stillExists = true;
      let known = false;
      try {
        const fresh = await api<MeetingStatus | null>(`/meetings/${encodeURIComponent(id)}`);
        if (gen !== generationRef.current || !mountedRef.current) return;
        known = true;
        stillExists = normalizeStatus(fresh) !== null;
      } catch (err) {
        if (gen !== generationRef.current || !mountedRef.current) return;
        if (apiStatus(err) === 404) {
          known = true;
          stillExists = false;
        }
      }
      if (known && !stillExists) draftGone = true;
    }
    if (gen !== generationRef.current || !mountedRef.current) return;
    setDeleting(false);
    if (draftGone) {
      if (currentKey) draftIds.delete(currentKey);
      const partial = !(audioResult === "ok" || audioResult === "missing");
      resetLocal(false);
      updatePhase("idle");
      if (partial) {
        setWarning(t("meeting.deletePartial"));
        setErrorCode("meeting_delete_partial");
      } else {
        setNotice(t("meeting.deleted"));
      }
      return;
    }
    if (draftResult === "uncertain") {
      setError(t("meeting.deleteUncertain"));
      setErrorCode("meeting_delete_uncertain");
    } else {
      setError(t("meeting.deleteFailed"));
      setErrorCode("meeting_delete_failed");
    }
  }

  async function finalizeRecovered() {
    const current = statusRef.current;
    const id = meetingIdRef.current;
    if (!current || !id || disablingForAction()) return;
    const gen = ++generationRef.current;
    abortLocalActivity(false);
    generationRef.current = gen;
    setError("");
    setWarning("");
    await finalizeRecording(gen, id, current.duration_ms || 1);
  }

  function disablingForAction(): boolean {
    return disabled || navigationPending || deleting;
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

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current++;
      abortLocalActivity(false);
    };
  }, []);

  useEffect(() => {
    if (disabled || !preflight || preflight.supports_diarization === false) return;
    if (!diarizeTouchedRef.current) {
      setDiarize(preflight.diarization_default !== false);
    }
  }, [preflight, disabled]);

  useEffect(() => {
    abortLocalActivity(true);
    resetLocal(true);
    recoveryMarkRef.current = "";
    diarizeTouchedRef.current = false;
    if (preflight && preflight.supports_diarization !== false) {
      setDiarize(preflight.diarization_default !== false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, workspaceId, noteId, contextEpoch]);

  useEffect(() => {
    recoveryMarkRef.current = "";
  }, [refreshToken]);

  useEffect(() => {
    if (navigationPending) {
      abortLocalActivity(true);
      updatePhase("idle");
      resetProgress();
    }
  }, [navigationPending, invalidationToken]);

  useEffect(() => {
    if (disabled || !workspaceId || !noteId || preflightStatus !== "ready" || navigationPending) {
      return;
    }
    const key = draftKey(workspaceId, noteId);
    const known = draftIds.get(key);
    if (!known) return;
    const mark = `${contextEpoch}:${known}:${refreshToken}`;
    if (recoveryMarkRef.current === mark) return;
    recoveryMarkRef.current = mark;
    void recoverStatus(known);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    api,
    workspaceId,
    noteId,
    contextEpoch,
    preflightStatus,
    disabled,
    navigationPending,
    refreshToken,
  ]);

  const active = !disabled && Boolean(noteId && workspaceId);
  const preflightReady =
    active &&
    preflightStatus === "ready" &&
    preflight?.enabled === true &&
    preflight.ready === true;
  const locked = navigationPending || deleting;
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
  const recoveryCanFinalize = Boolean(status && canFinalizeRecovered(status));
  const showDelete = Boolean(meetingId);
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

      {!preflightReady &&
      phase !== "recovering" &&
      phase !== "sealed" &&
      phase !== "ready" &&
      !meetingId ? (
        <p className="meeting-status" role="status" data-meeting-blocked="true">
          {blockedMessage()}
        </p>
      ) : null}

      {preflightReady ? (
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
                {(queueRef.current.length > 0 || pendingFinalizeDurationRef.current !== null) &&
                meetingId ? (
                  <button
                    type="button"
                    className="btn pri"
                    data-meeting-retry-upload="true"
                    disabled={locked}
                    onClick={() => {
                      const id = meetingIdRef.current;
                      if (!id) return;
                      const gen = ++generationRef.current;
                      uploadFailedRef.current = false;
                      updatePhase("uploading");
                      setError("");
                      setWarning("");
                      startTimer(gen);
                      void (async () => {
                        if (queueRef.current.length > 0) await ensureUpload(gen, id);
                        if (gen !== generationRef.current || !mountedRef.current) return;
                        if (uploadFailedRef.current) return;
                        const duration = pendingFinalizeDurationRef.current;
                        if (duration !== null && queueRef.current.length === 0) {
                          await finalizeRecording(gen, id, duration);
                        }
                      })();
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
              <p className="meeting-disclosure">{t("meeting.recoveryNotice")}</p>
              {status ? (
                <p className="meeting-status" role="status">
                  {t(
                    `meeting.state${status.state.charAt(0).toUpperCase()}${status.state.slice(1)}` as never,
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
                        <span className="meeting-timestamp">
                          [{formatTimestamp(segment.start_ms)}]
                        </span>{" "}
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
                    disabled={labelBusy || locked || speakerIds.length === 0}
                    onClick={() => void saveLabels()}
                  >
                    {labelBusy ? t("meeting.savingLabels") : t("meeting.saveLabels")}
                  </button>
                  <button
                    type="button"
                    className="btn line"
                    data-meeting-reload-labels="true"
                    disabled={labelBusy || locked || !meetingId}
                    onClick={() => {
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

              <div className="meeting-adopt">
                <p className="meeting-status">{t("meeting.adoptHeading")}</p>
                <div className="meeting-actions">
                  <button
                    type="button"
                    className="btn pri"
                    data-meeting-adopt-append="true"
                    disabled={adopting || labelBusy || locked}
                    onClick={() => void adopt("append")}
                  >
                    {adopting ? t("meeting.adopting") : t("meeting.appendToNote")}
                  </button>
                  <button
                    type="button"
                    className="btn line"
                    data-meeting-adopt-create="true"
                    disabled={adopting || labelBusy || locked}
                    onClick={() => void adopt("create")}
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
                {adoptMessage ? (
                  <p
                    className={adoptFailed ? "meeting-error" : "meeting-success"}
                    role={adoptFailed ? "alert" : "status"}
                    data-meeting-adopt-status="true"
                  >
                    {adoptMessage}
                  </p>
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
