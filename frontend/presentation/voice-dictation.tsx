import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  MeetingAdoptionCommitResult,
  MeetingPreflight,
  VoiceAvailability,
  VoiceTranscript,
  WikiClient,
} from "../contracts/wiki";
import { MeetingRecording } from "./meeting-recording";

type MeetingAdoptionRefreshOutcome =
  "refreshed" | "reconcile" | "partial" | "loss-access" | "loss-missing" | "loss-expired";

const MAX_AUDIO_BYTES = 4 * 1024 * 1024;
const MAX_DURATION_MS = 120000;
const AUDIO_TYPES = ["audio/webm", "audio/ogg", "audio/mp4", "audio/wav"];
const RECORDER_MIMES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/ogg",
  "audio/mp4",
];

const ERROR_KEYS: Record<string, string> = {
  voice_configuration_invalid: "voice.configInvalid",
  voice_base_url_invalid: "voice.baseUrlInvalid",
  voice_model_invalid: "voice.modelInvalid",
  voice_api_key_required: "voice.keyRequiredError",
  voice_api_key_invalid: "voice.keyInvalidError",
  voice_audio_invalid: "voice.audioInvalid",
  voice_consent_required: "voice.consentRequired",
  voice_disabled: "voice.disabled",
  voice_unconfigured: "voice.unconfigured",
  voice_config_changed: "voice.configChanged",
  collaboration_required: "voice.collaborationRequired",
  voice_too_large: "voice.tooLarge",
  voice_format_invalid: "voice.formatInvalid",
  voice_busy: "voice.busy",
  voice_endpoint_blocked: "voice.endpointBlocked",
  llm_credential_unreadable: "voice.credentialUnreadable",
  llm_encryption_key_unavailable: "voice.encryptionKeyUnavailable",
  voice_provider_failed: "voice.providerFailed",
  voice_response_invalid: "voice.responseInvalid",
  voice_timeout: "voice.timeout",
  voice_failed: "voice.failed",
};
const KNOWN_ERROR_CODES = new Set([
  ...Object.keys(ERROR_KEYS),
  "voice_mic_denied",
  "voice_unsupported",
  "voice_append_blocked",
]);

function localErrorKey(code: string): string {
  if (code === "voice_mic_denied") return "voice.micDenied";
  if (code === "voice_unsupported") return "voice.unsupported";
  if (code === "voice_append_blocked") return "voice.appendBlocked";
  return ERROR_KEYS[code] || "voice.failed";
}

function safeErrorCode(err: unknown): string {
  const code = errorCodeOf(err);
  return KNOWN_ERROR_CODES.has(code) ? code : "voice_failed";
}

function errorCodeFromName(name: string): string {
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
    return "voice_mic_denied";
  }
  if (name === "NotSupportedError") return "voice_unsupported";
  return "voice_failed";
}

function apiStatus(err: unknown): number {
  return err && typeof err === "object" && "status" in err
    ? Number((err as { status?: unknown }).status) || 0
    : 0;
}

function errorCodeOf(err: unknown): string {
  const message = err instanceof Error ? err.message : "";
  if (message) return message;
  const status = apiStatus(err);
  return status ? String(status) : "";
}

function isAbortError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === "object" &&
      "name" in err &&
      (err as { name?: unknown }).name === "AbortError",
  );
}

function voiceErrorKey(err: unknown): string {
  const code = errorCodeOf(err);
  if (ERROR_KEYS[code]) return ERROR_KEYS[code];
  const status = apiStatus(err);
  if (status === 403) return "voice.permissionDenied";
  if (status === 404) return "voice.noteUnavailable";
  if (status === 413) return "voice.tooLarge";
  if (status === 415) return "voice.formatInvalid";
  if (status === 429) return "voice.busy";
  if (status === 504) return "voice.timeout";
  return "voice.failed";
}

function normalizeMime(value: string): string {
  const base = value.split(";", 1)[0].trim().toLowerCase();
  return AUDIO_TYPES.includes(base) ? base : "";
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

function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function normalizeMeetingPreflight(value: unknown): MeetingPreflight | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.enabled !== "boolean" ||
    typeof value.ready !== "boolean" ||
    typeof value.provider !== "string" ||
    typeof value.recipient !== "string" ||
    typeof value.language !== "string" ||
    typeof value.supports_diarization !== "boolean" ||
    typeof value.diarization_default !== "boolean" ||
    !Array.isArray(value.formats) ||
    !finiteNumber(value.max_duration_ms) ||
    !finiteNumber(value.max_bytes) ||
    !finiteNumber(value.max_part_bytes) ||
    !finiteNumber(value.max_parts) ||
    !finiteNumber(value.audio_expiry_hours) ||
    !finiteNumber(value.draft_expiry_days) ||
    !finiteNumber(value.consent_version)
  ) {
    return null;
  }
  const formats = value.formats.filter(
    (item): item is "webm" | "ogg" | "mp4" | "wav" =>
      item === "webm" || item === "ogg" || item === "mp4" || item === "wav",
  );
  if (formats.length === 0) return null;
  const limits = isRecord(value.limits) ? value.limits : {};
  const maxDuration = finiteNumber(limits.max_duration_ms)
    ? limits.max_duration_ms
    : value.max_duration_ms;
  const maxBytes = finiteNumber(limits.max_bytes) ? limits.max_bytes : value.max_bytes;
  const partMax = finiteNumber(limits.part_max_bytes)
    ? limits.part_max_bytes
    : value.max_part_bytes;
  const maxParts = finiteNumber(limits.max_parts) ? limits.max_parts : value.max_parts;
  return {
    enabled: value.enabled,
    ready: value.ready,
    config_version:
      value.config_version === null || finiteNumber(value.config_version)
        ? (value.config_version as number | null)
        : null,
    provider: value.provider,
    language: value.language,
    recipient: value.recipient,
    supports_diarization: value.supports_diarization,
    diarization_default: value.diarization_default,
    formats,
    max_duration_ms: value.max_duration_ms,
    max_bytes: value.max_bytes,
    max_part_bytes: value.max_part_bytes,
    max_parts: value.max_parts,
    limits: {
      max_bytes: maxBytes,
      max_duration_ms: maxDuration,
      part_max_bytes: partMax,
      max_parts: maxParts,
    },
    retention: typeof value.retention === "string" ? value.retention : "delete_on_commit",
    audio_expiry_hours: value.audio_expiry_hours,
    draft_expiry_days: value.draft_expiry_days,
    consent_version: value.consent_version,
    note_id: typeof value.note_id === "string" ? value.note_id : "",
  };
}

export function VoiceDictation({
  api,
  noteId,
  workspaceId,
  disabled = false,
  disabledReason,
  refreshToken = 0,
  contextEpoch,
  invalidationToken = 0,
  navigationPending = false,
  onInsert,
  onNotify,
  principalId,
  meetingAccessDenied,
  editorRevision,
  editorDirty,
  editorComposing,
  onMeetingAdopted,
}: {
  api: WikiClient;
  noteId: string | null;
  workspaceId: string | null;
  disabled?: boolean;
  disabledReason?: string;
  refreshToken?: number;
  contextEpoch: number;
  invalidationToken?: number;
  navigationPending?: boolean;
  onInsert: (text: string, originEpoch: number) => boolean;
  onNotify: (msg: string) => void;
  principalId: string | null;
  meetingAccessDenied: boolean;
  editorRevision: number | null;
  editorDirty: boolean;
  editorComposing: boolean;
  onMeetingAdopted?: (
    result: MeetingAdoptionCommitResult,
  ) => Promise<MeetingAdoptionRefreshOutcome> | MeetingAdoptionRefreshOutcome | void;
}) {
  const { t } = useTranslation();
  const [audioMode, setAudioMode] = useState<"dictation" | "meeting">("dictation");
  const [meetingPreflight, setMeetingPreflight] = useState<MeetingPreflight | null>(null);
  const [meetingPreflightStatus, setMeetingPreflightStatus] = useState<
    "idle" | "loading" | "ready" | "blocked" | "error"
  >("idle");
  const [meetingPreflightCode, setMeetingPreflightCode] = useState("");
  const meetingPreflightGenRef = useRef(0);
  const [availability, setAvailability] = useState<VoiceAvailability | null>(null);
  const [preflightStatus, setPreflightStatus] = useState<
    "idle" | "loading" | "ready" | "blocked" | "error"
  >("idle");
  const [phase, setPhase] = useState<
    "idle" | "requesting" | "recording" | "recorded" | "sending" | "transcribed"
  >("idle");
  const [elapsedMs, setElapsedMs] = useState(0);
  const [durationMs, setDurationMs] = useState(0);
  const [blob, setBlob] = useState<Blob | null>(null);
  const [transcript, setTranscript] = useState("");
  const [error, setError] = useState("");
  const [errorCode, setErrorCode] = useState("");
  const rootRef = useRef<HTMLElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const noteIdRef = useRef(noteId);
  noteIdRef.current = noteId;
  const workspaceIdRef = useRef(workspaceId);
  workspaceIdRef.current = workspaceId;
  const generationRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const timerRef = useRef<number | undefined>(undefined);
  const autoStopRef = useRef<number | undefined>(undefined);
  const chunksRef = useRef<Blob[]>([]);
  const bytesRef = useRef(0);
  const baseMimeRef = useRef("audio/webm");
  const startedAtRef = useRef(0);
  const contextEpochRef = useRef(contextEpoch);
  contextEpochRef.current = contextEpoch;
  const navigationPendingRef = useRef(navigationPending);
  navigationPendingRef.current = navigationPending;
  const availabilityEpochRef = useRef(contextEpoch);
  const sessionEpochRef = useRef<number | null>(null);
  const transcriptEpochRef = useRef<number | null>(null);
  const lastInvalidationRef = useRef(invalidationToken);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const preflightStatusRef = useRef(preflightStatus);
  preflightStatusRef.current = preflightStatus;

  function clearTimers() {
    if (timerRef.current !== undefined) {
      window.clearInterval(timerRef.current);
      timerRef.current = undefined;
    }
    if (autoStopRef.current !== undefined) {
      window.clearTimeout(autoStopRef.current);
      autoStopRef.current = undefined;
    }
  }

  function stopStreamTracks() {
    const stream = streamRef.current;
    streamRef.current = null;
    if (!stream) return;
    for (const track of stream.getTracks()) {
      try {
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

  function teardownRecorder() {
    clearTimers();
    const recorder = recorderRef.current;
    recorderRef.current = null;
    detachRecorder(recorder);
    if (recorder && recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch {}
    }
    stopStreamTracks();
    chunksRef.current = [];
    bytesRef.current = 0;
  }

  function teardown() {
    generationRef.current++;
    abortRef.current?.abort();
    abortRef.current = null;
    teardownRecorder();
  }

  function cancelAll() {
    // A completed preview owns no active request. Keep the settled note's recheck alive.
    if (phase !== "transcribed") teardown();
    sessionEpochRef.current = null;
    transcriptEpochRef.current = null;
    setPhase("idle");
    setBlob(null);
    setTranscript("");
    setDurationMs(0);
    setElapsedMs(0);
    setError("");
    setErrorCode("");
  }

  function failRecording(code: string) {
    generationRef.current++;
    abortRef.current?.abort();
    abortRef.current = null;
    const recorder = recorderRef.current;
    recorderRef.current = null;
    detachRecorder(recorder);
    clearTimers();
    if (recorder && recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch {}
    }
    stopStreamTracks();
    chunksRef.current = [];
    bytesRef.current = 0;
    sessionEpochRef.current = null;
    transcriptEpochRef.current = null;
    setBlob(null);
    setTranscript("");
    setDurationMs(0);
    setElapsedMs(0);
    setPhase("idle");
    const safeCode = KNOWN_ERROR_CODES.has(code) ? code : "voice_failed";
    setErrorCode(safeCode);
    setError(t(localErrorKey(safeCode) as never));
  }

  function runPreflight(note: string, gen: number, controller: AbortController) {
    void api<VoiceAvailability>(`/notes/${encodeURIComponent(note)}/transcribe`, {
      signal: controller.signal,
    })
      .then((next) => {
        if (gen !== generationRef.current || !mountedRef.current) return;
        abortRef.current = null;
        setAvailability(next);
        setPreflightStatus(next.enabled && next.ready ? "ready" : "blocked");
      })
      .catch((err: unknown) => {
        if (gen !== generationRef.current || !mountedRef.current || isAbortError(err)) return;
        abortRef.current = null;
        setAvailability(null);
        setPreflightStatus("error");
        setErrorCode(safeErrorCode(err));
        setError(t(voiceErrorKey(err) as never));
      });
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      teardown();
    };
  }, []);

  useEffect(() => {
    if (invalidationToken === lastInvalidationRef.current) return;
    lastInvalidationRef.current = invalidationToken;
    generationRef.current++;
    abortRef.current?.abort();
    abortRef.current = null;
    teardownRecorder();
    setBlob(null);
    setDurationMs(0);
    setElapsedMs(0);
    setError("");
    setErrorCode("");
    if (preflightStatusRef.current === "loading") {
      setPreflightStatus("error");
      setErrorCode("voice_failed");
      setError(t("voice.failed"));
    }
    sessionEpochRef.current = null;
    if (phaseRef.current !== "transcribed") {
      transcriptEpochRef.current = null;
      setTranscript("");
      setPhase("idle");
    }
  }, [invalidationToken]);

  useEffect(() => {
    teardown();
    availabilityEpochRef.current = contextEpochRef.current;
    sessionEpochRef.current = null;
    transcriptEpochRef.current = null;
    setPhase("idle");
    setBlob(null);
    setTranscript("");
    setDurationMs(0);
    setElapsedMs(0);
    setError("");
    setErrorCode("");
    setAvailability(null);
    if (disabled || !noteId || !workspaceId) {
      setPreflightStatus(disabled ? "blocked" : "idle");
      return;
    }
    const gen = ++generationRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    setPreflightStatus("loading");
    runPreflight(noteId, gen, controller);
    return () => {
      controller.abort();
    };
  }, [api, noteId, workspaceId, disabled, refreshToken]);

  useEffect(() => {
    if (navigationPending) return;
    if (availabilityEpochRef.current === contextEpoch) return;
    availabilityEpochRef.current = contextEpoch;
    if (disabled || !noteId || !workspaceId) return;
    const gen = ++generationRef.current;
    const controller = new AbortController();
    abortRef.current?.abort();
    abortRef.current = controller;
    setPreflightStatus("loading");
    setError("");
    setErrorCode("");
    runPreflight(noteId, gen, controller);
    return () => {
      controller.abort();
    };
  }, [api, contextEpoch, disabled, navigationPending, noteId, workspaceId]);

  useEffect(() => {
    meetingPreflightGenRef.current++;
    const gen = meetingPreflightGenRef.current;
    const controller = new AbortController();
    setMeetingPreflight(null);
    setMeetingPreflightCode("");
    if (disabled || !noteId || !workspaceId) {
      setMeetingPreflightStatus(disabled ? "blocked" : "idle");
      return () => {
        controller.abort();
        meetingPreflightGenRef.current++;
      };
    }
    setMeetingPreflightStatus("loading");
    void api<MeetingPreflight>(`/notes/${encodeURIComponent(noteId)}/meetings/preflight`, {
      signal: controller.signal,
    })
      .then((raw) => {
        if (gen !== meetingPreflightGenRef.current || !mountedRef.current) return;
        const next = normalizeMeetingPreflight(raw);
        if (!next || next.note_id !== noteId) {
          setMeetingPreflightStatus("error");
          setMeetingPreflightCode("preflight_error");
          return;
        }
        setMeetingPreflight(next);
        if (next.enabled && next.ready) {
          setMeetingPreflightStatus("ready");
        } else if (!next.enabled) {
          setMeetingPreflightStatus("blocked");
          setMeetingPreflightCode("meetings_disabled_workspace");
        } else {
          setMeetingPreflightStatus("blocked");
          setMeetingPreflightCode("meetings_unconfigured");
        }
      })
      .catch((err: unknown) => {
        if (gen !== meetingPreflightGenRef.current || !mountedRef.current || isAbortError(err)) {
          return;
        }
        const detail = errorCodeOf(err);
        const status = apiStatus(err);
        if (status === 404 && detail === "meetings_disabled") {
          setMeetingPreflightStatus("blocked");
          setMeetingPreflightCode("meetings_disabled");
        } else if (status === 409 && detail === "collaboration_required") {
          setMeetingPreflightStatus("blocked");
          setMeetingPreflightCode("collaboration_required");
        } else if (status === 403) {
          setMeetingPreflightStatus("blocked");
          setMeetingPreflightCode("forbidden");
        } else if (status === 404) {
          setMeetingPreflightStatus("error");
          setMeetingPreflightCode("note_unavailable");
        } else {
          setMeetingPreflightStatus("error");
          setMeetingPreflightCode("preflight_error");
        }
      });
    return () => {
      controller.abort();
      meetingPreflightGenRef.current++;
    };
  }, [api, noteId, workspaceId, disabled, refreshToken, contextEpoch]);

  async function startRecording() {
    if (navigationPendingRef.current || disabledRef.current || !noteId || !workspaceId) return;
    if (preflightStatus !== "ready" || phase !== "idle" || !availability?.ready) return;
    const candidate = pickRecorderMime();
    if (!candidate) {
      setErrorCode("voice_unsupported");
      setError(t("voice.unsupported"));
      return;
    }
    const baseMime = normalizeMime(candidate);
    if (!baseMime) {
      setErrorCode("voice_unsupported");
      setError(t("voice.unsupported"));
      return;
    }
    const gen = ++generationRef.current;
    transcriptEpochRef.current = null;
    sessionEpochRef.current = contextEpochRef.current;
    setError("");
    setErrorCode("");
    setBlob(null);
    setTranscript("");
    setDurationMs(0);
    setElapsedMs(0);
    setPhase("requesting");
    baseMimeRef.current = baseMime;
    startedAtRef.current = 0;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (
        gen !== generationRef.current ||
        !mountedRef.current ||
        disabledRef.current ||
        noteId !== noteIdRef.current ||
        workspaceId !== workspaceIdRef.current
      ) {
        for (const track of stream.getTracks()) {
          try {
            track.stop();
          } catch {}
        }
        return;
      }
      streamRef.current = stream;
      let recorder: MediaRecorder;
      try {
        recorder = new MediaRecorder(stream, { mimeType: candidate });
      } catch {
        generationRef.current++;
        teardownRecorder();
        sessionEpochRef.current = null;
        transcriptEpochRef.current = null;
        setBlob(null);
        setTranscript("");
        setDurationMs(0);
        setElapsedMs(0);
        setPhase("idle");
        setErrorCode("voice_unsupported");
        setError(t("voice.unsupported"));
        return;
      }
      recorderRef.current = recorder;
      chunksRef.current = [];
      bytesRef.current = 0;
      recorder.ondataavailable = (event: BlobEvent) => {
        if (gen !== generationRef.current || !mountedRef.current) return;
        const data = event.data;
        if (!data || !data.size) return;
        if (bytesRef.current + data.size > MAX_AUDIO_BYTES) {
          failRecording("voice_too_large");
          return;
        }
        chunksRef.current.push(data);
        bytesRef.current += data.size;
      };
      recorder.onerror = () => {
        if (gen === generationRef.current && mountedRef.current) failRecording("voice_failed");
      };
      recorder.onstop = () => {
        if (gen !== generationRef.current || !mountedRef.current) return;
        clearTimers();
        if (recorderRef.current === recorder) recorderRef.current = null;
        detachRecorder(recorder);
        stopStreamTracks();
        const total = chunksRef.current.reduce((sum, chunk) => sum + chunk.size, 0);
        if (total > MAX_AUDIO_BYTES) {
          failRecording("voice_too_large");
          return;
        }
        if (!total) {
          chunksRef.current = [];
          bytesRef.current = 0;
          sessionEpochRef.current = null;
          transcriptEpochRef.current = null;
          setBlob(null);
          setDurationMs(0);
          setElapsedMs(0);
          setPhase("idle");
          setErrorCode("voice_audio_invalid");
          setError(t("voice.audioInvalid"));
          return;
        }
        const duration = Math.min(MAX_DURATION_MS, Math.max(1, Date.now() - startedAtRef.current));
        const audio = new Blob(chunksRef.current, { type: baseMimeRef.current });
        chunksRef.current = [];
        bytesRef.current = 0;
        setBlob(audio);
        setDurationMs(duration);
        setElapsedMs(duration);
        setPhase("recorded");
      };
      try {
        recorder.start(250);
      } catch (err) {
        const name = err && typeof err === "object" && "name" in err ? String(err.name) : "";
        const code = errorCodeFromName(name);
        generationRef.current++;
        teardownRecorder();
        sessionEpochRef.current = null;
        transcriptEpochRef.current = null;
        setBlob(null);
        setTranscript("");
        setDurationMs(0);
        setElapsedMs(0);
        setPhase("idle");
        setErrorCode(code);
        setError(t(localErrorKey(code) as never));
        return;
      }
      startedAtRef.current = Date.now();
      setPhase("recording");
      setElapsedMs(0);
      timerRef.current = window.setInterval(() => {
        if (gen !== generationRef.current) return;
        setElapsedMs(Math.min(MAX_DURATION_MS, Math.max(0, Date.now() - startedAtRef.current)));
      }, 200);
      autoStopRef.current = window.setTimeout(() => {
        if (gen !== generationRef.current) return;
        stopRecorder(gen);
      }, MAX_DURATION_MS);
    } catch (err) {
      if (gen !== generationRef.current || !mountedRef.current) return;
      const name = err && typeof err === "object" && "name" in err ? String(err.name) : "";
      const code = errorCodeFromName(name);
      generationRef.current++;
      teardownRecorder();
      sessionEpochRef.current = null;
      transcriptEpochRef.current = null;
      setBlob(null);
      setTranscript("");
      setDurationMs(0);
      setElapsedMs(0);
      setPhase("idle");
      setErrorCode(code);
      setError(t(localErrorKey(code) as never));
    }
  }

  function stopRecorder(gen?: number) {
    if (gen !== undefined && gen !== generationRef.current) return;
    clearTimers();
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch {
        stopStreamTracks();
        chunksRef.current = [];
        bytesRef.current = 0;
        sessionEpochRef.current = null;
        transcriptEpochRef.current = null;
        setBlob(null);
        setDurationMs(0);
        setElapsedMs(0);
        setPhase("idle");
        setErrorCode("voice_failed");
        setError(t("voice.failed"));
      }
      return;
    }
    stopStreamTracks();
    setPhase("idle");
  }

  async function sendAudio() {
    if (
      navigationPendingRef.current ||
      disabledRef.current ||
      !blob ||
      phase !== "recorded" ||
      !noteId ||
      !workspaceId
    )
      return;
    const note = noteId;
    const workspace = workspaceId;
    const audio = blob;
    const sessionEpoch = sessionEpochRef.current ?? contextEpochRef.current;
    const expectedVersion = availability?.config_version || "";
    let posted = false;
    const gen = ++generationRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    setPhase("sending");
    setError("");
    setErrorCode("");
    try {
      const fresh = await api<VoiceAvailability>(`/notes/${encodeURIComponent(note)}/transcribe`, {
        signal: controller.signal,
      });
      if (
        gen !== generationRef.current ||
        !mountedRef.current ||
        noteIdRef.current !== note ||
        workspaceIdRef.current !== workspace ||
        disabledRef.current ||
        navigationPendingRef.current ||
        contextEpochRef.current !== sessionEpoch
      ) {
        return;
      }
      setAvailability(fresh);
      if (!fresh.enabled) {
        setPreflightStatus("blocked");
        sessionEpochRef.current = null;
        transcriptEpochRef.current = null;
        setBlob(null);
        setDurationMs(0);
        setPhase("idle");
        setErrorCode("voice_disabled");
        setError(t("voice.disabled"));
        return;
      }
      if (!fresh.ready || !fresh.config_version) {
        setPreflightStatus("blocked");
        sessionEpochRef.current = null;
        transcriptEpochRef.current = null;
        setBlob(null);
        setDurationMs(0);
        setPhase("idle");
        setErrorCode("voice_unconfigured");
        setError(t("voice.unconfigured"));
        return;
      }
      if (fresh.config_version !== expectedVersion) {
        abortRef.current = null;
        setPreflightStatus("ready");
        setPhase("recorded");
        setErrorCode("voice_config_changed");
        setError(t("voice.configChanged"));
        return;
      }
      setPreflightStatus("ready");
      const headers: Record<string, string> = {
        "X-Voice-Consent": "1",
        "X-Voice-Config": expectedVersion,
      };
      if (durationMs > 0) {
        headers["X-Voice-Duration-Ms"] = String(
          Math.min(MAX_DURATION_MS, Math.max(1, Math.round(durationMs))),
        );
      }
      posted = true;
      const res = await api<VoiceTranscript>(`/notes/${encodeURIComponent(note)}/transcribe`, {
        method: "POST",
        headers,
        body: audio,
        signal: controller.signal,
      });
      if (gen !== generationRef.current || !mountedRef.current) return;
      abortRef.current = null;
      if (
        noteIdRef.current !== note ||
        workspaceIdRef.current !== workspace ||
        navigationPendingRef.current ||
        contextEpochRef.current !== sessionEpoch
      )
        return;
      const text = res && typeof res.text === "string" ? res.text : "";
      if (!text.trim()) {
        sessionEpochRef.current = null;
        transcriptEpochRef.current = null;
        setBlob(null);
        setDurationMs(0);
        setPhase("idle");
        setErrorCode("voice_response_invalid");
        setError(t("voice.responseInvalid"));
        return;
      }
      transcriptEpochRef.current = sessionEpoch;
      sessionEpochRef.current = null;
      setBlob(null);
      setDurationMs(0);
      setTranscript(text);
      setPhase("transcribed");
    } catch (err) {
      if (gen !== generationRef.current || !mountedRef.current || isAbortError(err)) return;
      abortRef.current = null;
      const code = errorCodeOf(err);
      const status = apiStatus(err);
      setErrorCode(safeErrorCode(err));
      setError(
        t(
          (code === "voice_config_changed" && posted
            ? "voice.configChangedAfterSend"
            : voiceErrorKey(err)) as never,
        ),
      );
      if (status === 413 || status === 415 || (status === 400 && code === "voice_audio_invalid")) {
        sessionEpochRef.current = null;
        transcriptEpochRef.current = null;
        setBlob(null);
        setDurationMs(0);
        setPhase("idle");
        return;
      }
      if (
        status === 409 &&
        (code === "voice_disabled" ||
          code === "voice_unconfigured" ||
          code === "collaboration_required")
      ) {
        setPreflightStatus("blocked");
        setAvailability(null);
        sessionEpochRef.current = null;
        transcriptEpochRef.current = null;
        setBlob(null);
        setDurationMs(0);
        setPhase("idle");
        return;
      }
      setPhase("recorded");
    }
  }

  function onFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || phase !== "idle" || disabledRef.current || navigationPendingRef.current) return;
    if (preflightStatus !== "ready" || !availability?.ready) return;
    const mime = normalizeMime(file.type);
    if (!mime) {
      setErrorCode("voice_format_invalid");
      setError(t("voice.formatInvalid"));
      return;
    }
    if (file.size > MAX_AUDIO_BYTES) {
      setErrorCode("voice_too_large");
      setError(t("voice.tooLarge"));
      return;
    }
    if (!file.size) {
      setErrorCode("voice_audio_invalid");
      setError(t("voice.audioInvalid"));
      return;
    }
    transcriptEpochRef.current = null;
    sessionEpochRef.current = contextEpochRef.current;
    setBlob(file.slice(0, file.size, mime));
    setDurationMs(0);
    setTranscript("");
    setError("");
    setErrorCode("");
    setPhase("recorded");
  }

  function appendTranscript() {
    const epoch = transcriptEpochRef.current;
    if (phase !== "transcribed" || !transcript.trim() || epoch === null) return;
    const ok = onInsert(transcript, epoch);
    if (!ok) {
      setErrorCode("voice_append_blocked");
      setError(t("voice.appendBlocked"));
      return;
    }
    onNotify(t("voice.appended"));
    transcriptEpochRef.current = null;
    sessionEpochRef.current = null;
    setTranscript("");
    setError("");
    setErrorCode("");
    setPhase("idle");
    rootRef.current?.focus({ preventScroll: true });
  }

  const active = !disabled && Boolean(noteId && workspaceId);
  const ready =
    active && preflightStatus === "ready" && availability?.enabled === true && availability.ready;
  const recorderMime = pickRecorderMime();
  const canRecord = ready && phase === "idle" && !navigationPending && Boolean(recorderMime);
  const canUpload = ready && phase === "idle" && !navigationPending;
  const displayErrorCode = KNOWN_ERROR_CODES.has(errorCode) ? errorCode : "voice_failed";

  const quickBusy = phase === "requesting" || phase === "recording" || phase === "sending";
  return (
    <section
      ref={rootRef}
      tabIndex={-1}
      className="voice-dictation"
      aria-label={t("voice.label")}
      data-voice-phase={phase}
      data-voice-status={disabled ? "disabled" : preflightStatus}
      data-voice-disabled={disabled ? "true" : undefined}
      data-audio-mode={audioMode}
    >
      <div className="voice-dictation-head">
        <b>{t("voice.label")}</b>
        {audioMode === "dictation" && phase === "recording" && (
          <span className="voice-timer" role="timer" aria-label={t("voice.timerLabel")}>
            {formatDuration(elapsedMs)}
          </span>
        )}
      </div>
      <div className="voice-mode-tabs" role="group" aria-label={t("meeting.modeTabLabel")}>
        <button
          type="button"
          className="voice-mode-tab"
          aria-pressed={audioMode === "dictation"}
          data-audio-mode-tab="dictation"
          onClick={() => setAudioMode("dictation")}
        >
          {t("meeting.tabDictation")}
        </button>
        <button
          type="button"
          className="voice-mode-tab"
          aria-pressed={audioMode === "meeting"}
          data-audio-mode-tab="meeting"
          disabled={quickBusy}
          onClick={() => setAudioMode("meeting")}
        >
          {t("meeting.tabMeeting")}
        </button>
      </div>
      {audioMode === "meeting" ? (
        <MeetingRecording
          api={api}
          noteId={noteId}
          workspaceId={workspaceId}
          disabled={disabled}
          disabledReason={disabledReason}
          refreshToken={refreshToken}
          contextEpoch={contextEpoch}
          invalidationToken={invalidationToken}
          navigationPending={navigationPending}
          preflight={meetingPreflight}
          preflightStatus={meetingPreflightStatus}
          preflightCode={meetingPreflightCode}
          principalId={principalId}
          accessDenied={meetingAccessDenied}
          editorRevision={editorRevision}
          editorDirty={editorDirty}
          editorComposing={editorComposing}
          onMeetingAdopted={onMeetingAdopted}
        />
      ) : null}
      {audioMode === "dictation" ? (
        <>
          {disabled && (
            <p className="voice-status" role="status">
              {disabledReason || t("voice.disabled")}
            </p>
          )}
          {!disabled && !noteId && (
            <p className="voice-status" role="status">
              {t("voice.saveFirst")}
            </p>
          )}
          {active && preflightStatus === "loading" && (
            <p className="voice-status" role="status">
              {t("voice.checking")}
            </p>
          )}
          {active && preflightStatus === "blocked" && availability && (
            <p className="voice-status" role="status">
              {!availability.enabled ? t("voice.disabled") : t("voice.unconfigured")}
            </p>
          )}
          {active && preflightStatus === "ready" && phase === "idle" && !recorderMime && (
            <p className="voice-note is-warning" role="status">
              {t("voice.unsupported")}
            </p>
          )}
          {active && preflightStatus === "ready" && phase === "idle" && (
            <p className="voice-consent" role="note">
              {t("voice.consent")}
            </p>
          )}
          {phase === "requesting" && (
            <p className="voice-status" role="status">
              {t("voice.requestingMic")}
            </p>
          )}
          {phase === "recording" && (
            <p className="voice-status" role="status">
              {t("voice.recording")}
            </p>
          )}
          {phase === "recorded" && blob && (
            <p className="voice-status" role="status">
              {durationMs > 0
                ? t("voice.readyToSend", {
                    seconds: (durationMs / 1000).toFixed(1),
                    kb: Math.max(1, Math.ceil(blob.size / 1024)),
                  })
                : t("voice.readyToSendUpload", {
                    kb: Math.max(1, Math.ceil(blob.size / 1024)),
                  })}
            </p>
          )}
          {phase === "sending" && (
            <p className="voice-status" role="status">
              {t("voice.sending")}
            </p>
          )}
          {phase === "transcribed" && (
            <div className="voice-transcript">
              <p className="vh" role="status" aria-live="polite" data-voice-preview-announcement="">
                {t("voice.previewReady")}
              </p>
              <p className="voice-transcript-note">{t("voice.transcriptReady")}</p>
              <p className="voice-transcript-text" data-voice-transcript="">
                {transcript}
              </p>
            </div>
          )}
          {error && (
            <p className="voice-error" role="alert" data-voice-error-code={displayErrorCode}>
              {error}
            </p>
          )}
          <div className="voice-actions">
            {phase === "idle" && (
              <>
                <button
                  type="button"
                  className="btn pri voice-record-btn"
                  disabled={!canRecord}
                  aria-label={t("voice.record")}
                  onClick={() => void startRecording()}
                >
                  {t("voice.record")}
                </button>
                {ready && (
                  <label
                    className={
                      "btn line voice-upload-btn" + (navigationPending ? " is-disabled" : "")
                    }
                    aria-disabled={navigationPending || undefined}
                  >
                    <span>{t("voice.upload")}</span>
                    <input
                      ref={fileInputRef}
                      className="vh"
                      type="file"
                      accept=".webm,.ogg,.mp4,.wav,audio/webm,audio/ogg,audio/mp4,audio/wav"
                      aria-label={t("voice.upload")}
                      disabled={!canUpload}
                      onChange={onFileChange}
                    />
                  </label>
                )}
              </>
            )}
            {phase === "requesting" && (
              <button type="button" className="btn line" onClick={cancelAll}>
                {t("voice.cancel")}
              </button>
            )}
            {phase === "recording" && (
              <>
                <button type="button" className="btn pri" onClick={() => stopRecorder()}>
                  {t("voice.stop")}
                </button>
                <button type="button" className="btn line" onClick={cancelAll}>
                  {t("voice.cancel")}
                </button>
              </>
            )}
            {phase === "recorded" && (
              <>
                <button
                  type="button"
                  className="btn pri"
                  disabled={preflightStatus !== "ready" || navigationPending}
                  onClick={() => void sendAudio()}
                >
                  {t("voice.send")}
                </button>
                <button type="button" className="btn line" onClick={cancelAll}>
                  {t("voice.cancel")}
                </button>
              </>
            )}
            {phase === "sending" && (
              <button type="button" className="btn line" onClick={cancelAll}>
                {t("voice.cancel")}
              </button>
            )}
            {phase === "transcribed" && (
              <>
                <button
                  type="button"
                  className="btn pri"
                  disabled={!transcript.trim()}
                  onClick={appendTranscript}
                >
                  {t("voice.append")}
                </button>
                <button type="button" className="btn line" onClick={cancelAll}>
                  {t("voice.cancel")}
                </button>
              </>
            )}
          </div>
        </>
      ) : null}
    </section>
  );
}
