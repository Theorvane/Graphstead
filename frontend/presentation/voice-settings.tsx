import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as Switch from "@radix-ui/react-switch";
import type {
  MeetingSettings,
  MeetingSettingsUpdate,
  VoiceLanguage,
  VoiceSettings,
  VoiceSettingsUpdate,
  WikiClient,
} from "../contracts/wiki";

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isVoiceSettings(value: unknown): value is VoiceSettings {
  if (!isRecord(value)) return false;
  return (
    typeof value.enabled === "boolean" &&
    typeof value.base_url === "string" &&
    typeof value.model === "string" &&
    (value.language === "auto" || value.language === "ko" || value.language === "en") &&
    typeof value.api_key_present === "boolean" &&
    (value.api_key_version === null || typeof value.api_key_version === "number") &&
    typeof value.api_key_readable === "boolean" &&
    typeof value.needs_rotation === "boolean"
  );
}

function isMeetingSettings(value: unknown): value is MeetingSettings {
  if (!isRecord(value)) return false;
  return (
    typeof value.enabled === "boolean" &&
    typeof value.provider === "string" &&
    typeof value.language === "string" &&
    (value.config_version === null || typeof value.config_version === "number") &&
    typeof value.api_key_present === "boolean" &&
    (value.api_key_version === null || typeof value.api_key_version === "number") &&
    typeof value.api_key_readable === "boolean" &&
    typeof value.needs_rotation === "boolean"
  );
}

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
};

const MEETING_ERROR_KEYS: Record<string, string> = {
  meeting_configuration_invalid: "meeting.configInvalid",
  meeting_api_key_invalid: "meeting.keyInvalid",
  meeting_api_key_required: "meeting.keyRequired",
  meetings_disabled: "meeting.deploymentDisabled",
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

export function VoiceSettingsSection({
  api,
  isOwner = true,
  onNotify,
  onSaved,
}: {
  api: WikiClient;
  isOwner?: boolean;
  onNotify: (msg: string) => void;
  onSaved?: () => void;
}) {
  const { t } = useTranslation();
  const [saved, setSaved] = useState<VoiceSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [forbidden, setForbidden] = useState(!isOwner);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [result, setResult] = useState("");
  const [enabled, setEnabled] = useState(false);
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [language, setLanguage] = useState<VoiceLanguage>("auto");
  const [apiKey, setApiKey] = useState("");
  const [clearRequested, setClearRequested] = useState(false);

  const [meetingSaved, setMeetingSaved] = useState<MeetingSettings | null>(null);
  const [meetingLoading, setMeetingLoading] = useState(true);
  const [meetingForbidden, setMeetingForbidden] = useState(!isOwner);
  const [meetingBusy, setMeetingBusy] = useState(false);
  const [meetingFailed, setMeetingFailed] = useState(false);
  const [meetingDeploymentDisabled, setMeetingDeploymentDisabled] = useState(false);
  const [meetingResult, setMeetingResult] = useState("");
  const [meetingEnabled, setMeetingEnabled] = useState(false);
  const [meetingKey, setMeetingKey] = useState("");
  const [meetingClearRequested, setMeetingClearRequested] = useState(false);

  const mountedRef = useRef(true);
  const keyInputRef = useRef<HTMLInputElement | null>(null);
  const meetingKeyInputRef = useRef<HTMLInputElement | null>(null);
  const voiceSeqRef = useRef(0);
  const meetingSeqRef = useRef(0);

  function wipeKeyInput(updateState = true) {
    const node = keyInputRef.current;
    if (node) {
      try {
        node.value = "";
      } catch {}
    }
    if (updateState) setApiKey("");
  }

  function wipeMeetingKeyInput(updateState = true) {
    const node = meetingKeyInputRef.current;
    if (node) {
      try {
        node.value = "";
      } catch {}
    }
    if (updateState) setMeetingKey("");
  }

  function applySaved(next: VoiceSettings) {
    setSaved(next);
    setEnabled(next.enabled);
    setBaseUrl(next.base_url);
    setModel(next.model);
    setLanguage(next.language);
    wipeKeyInput(true);
    setClearRequested(false);
  }

  function applyMeetingSaved(next: MeetingSettings) {
    setMeetingSaved(next);
    setMeetingEnabled(next.enabled);
    setMeetingDeploymentDisabled(false);
    wipeMeetingKeyInput(true);
    setMeetingClearRequested(false);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      voiceSeqRef.current++;
      meetingSeqRef.current++;
      wipeKeyInput(false);
      wipeMeetingKeyInput(false);
    };
  }, [api, isOwner]);

  useEffect(() => {
    if (!isOwner) {
      setForbidden(true);
      setLoading(false);
      wipeKeyInput(true);
      return;
    }
    let active = true;
    const controller = new AbortController();
    const seq = ++voiceSeqRef.current;
    void api<VoiceSettings>("/settings/voice", { signal: controller.signal })
      .then((next) => {
        if (!active || seq !== voiceSeqRef.current || !mountedRef.current) return;
        if (!isVoiceSettings(next)) {
          setFailed(true);
          setResult(t("voice.loadFailed"));
          setLoading(false);
          return;
        }
        applySaved(next);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!active || seq !== voiceSeqRef.current || !mountedRef.current) return;
        setLoading(false);
        if (apiStatus(err) === 403) {
          setForbidden(true);
          return;
        }
        setFailed(true);
        setResult(errorText(err, "load"));
      });
    return () => {
      active = false;
      controller.abort();
      voiceSeqRef.current++;
    };
  }, [api, isOwner]);

  useEffect(() => {
    if (!isOwner) {
      setMeetingForbidden(true);
      setMeetingLoading(false);
      wipeMeetingKeyInput(true);
      return;
    }
    let active = true;
    const controller = new AbortController();
    const seq = ++meetingSeqRef.current;
    void api<MeetingSettings>("/settings/meetings", { signal: controller.signal })
      .then((next) => {
        if (!active || seq !== meetingSeqRef.current || !mountedRef.current) return;
        if (!isMeetingSettings(next)) {
          setMeetingFailed(true);
          setMeetingResult(t("meeting.loadFailed"));
          setMeetingLoading(false);
          return;
        }
        applyMeetingSaved(next);
        setMeetingLoading(false);
      })
      .catch((err: unknown) => {
        if (!active || seq !== meetingSeqRef.current || !mountedRef.current) return;
        setMeetingLoading(false);
        if (apiStatus(err) === 403) {
          setMeetingForbidden(true);
          return;
        }
        if (apiStatus(err) === 404) {
          setMeetingDeploymentDisabled(true);
          setMeetingFailed(false);
          return;
        }
        setMeetingFailed(true);
        setMeetingResult(meetingErrorText(err, "load"));
      });
    return () => {
      active = false;
      controller.abort();
      meetingSeqRef.current++;
    };
  }, [api, isOwner]);

  function errorText(err: unknown, context: "load" | "save" = "save"): string {
    if (apiStatus(err) === 403) return t("voice.ownerOnly");
    const key = ERROR_KEYS[apiDetail(err)];
    if (key) return t(key as never);
    return context === "load" ? t("voice.loadFailed") : t("voice.saveFailed");
  }

  function meetingErrorText(err: unknown, context: "load" | "save" = "save"): string {
    if (apiStatus(err) === 403) return t("meeting.ownerOnly");
    if (apiStatus(err) === 404) return t("meeting.deploymentDisabled");
    const key = MEETING_ERROR_KEYS[apiDetail(err)];
    if (key) return t(key as never);
    return context === "load" ? t("meeting.loadFailed") : t("meeting.saveFailed");
  }

  const trimmedBaseUrl = baseUrl.trim();
  const trimmedModel = model.trim();
  let destinationChanged = false;
  if (saved?.base_url && trimmedBaseUrl) {
    try {
      destinationChanged = new URL(saved.base_url).origin !== new URL(trimmedBaseUrl).origin;
    } catch {
      destinationChanged = false;
    }
  }
  let clientError = "";
  if (saved && !clearRequested) {
    if (apiKey && !/^[!-~]{1,512}$/.test(apiKey)) {
      clientError = t("voice.keyInvalidError");
    } else if ((enabled || saved.api_key_present) && !trimmedBaseUrl) {
      clientError = t("voice.baseUrlInvalid");
    } else if ((enabled || saved.api_key_present) && !trimmedModel) {
      clientError = t("voice.modelInvalid");
    } else if (enabled && saved.api_key_present && !saved.api_key_readable && !apiKey) {
      clientError = t("voice.credentialUnreadable");
    } else if (enabled && !saved.api_key_present && !apiKey) {
      clientError = t("voice.keyRequiredError");
    } else if (saved.api_key_present && !apiKey && destinationChanged) {
      clientError = t("voice.keyRequiredError");
    }
  }

  let meetingClientError = "";
  if (meetingSaved && !meetingDeploymentDisabled && !meetingClearRequested) {
    if (meetingKey && !/^[!-~]{1,512}$/.test(meetingKey)) {
      meetingClientError = t("meeting.keyInvalidError");
    } else if (
      meetingEnabled &&
      meetingSaved.api_key_present &&
      !meetingSaved.api_key_readable &&
      !meetingKey
    ) {
      meetingClientError = t("meeting.credentialUnreadable");
    } else if (meetingEnabled && !meetingSaved.api_key_present && !meetingKey) {
      meetingClientError = t("meeting.keyRequiredError");
    }
  }

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || loading || forbidden || !saved || clientError) return;
    setBusy(true);
    setFailed(false);
    setResult("");
    const seq = ++voiceSeqRef.current;
    const payload: VoiceSettingsUpdate = clearRequested
      ? {
          enabled: false,
          base_url: "",
          model: "",
          language: "auto",
          clear_api_key: true,
        }
      : {
          enabled,
          base_url: trimmedBaseUrl,
          model: trimmedModel,
          language,
          ...(apiKey ? { api_key: apiKey } : {}),
        };
    wipeKeyInput(true);
    try {
      const next = await api<VoiceSettings>("/settings/voice", {
        method: "PUT",
        body: payload,
      });
      if (!mountedRef.current || seq !== voiceSeqRef.current) return;
      if (!isVoiceSettings(next)) {
        setFailed(true);
        setResult(t("voice.loadFailed"));
        return;
      }
      applySaved(next);
      const message = clearRequested ? t("voice.removed") : t("voice.saved");
      setResult(message);
      onNotify(message);
      onSaved?.();
    } catch (err) {
      if (!mountedRef.current || seq !== voiceSeqRef.current) return;
      if (apiStatus(err) === 403) setForbidden(true);
      setFailed(true);
      setResult(errorText(err));
    } finally {
      if (mountedRef.current && seq === voiceSeqRef.current) {
        setBusy(false);
        wipeKeyInput(true);
      }
    }
  }

  async function submitMeeting() {
    if (
      meetingBusy ||
      meetingLoading ||
      meetingForbidden ||
      meetingDeploymentDisabled ||
      !meetingSaved
    )
      return;
    if (meetingClientError) return;
    setMeetingBusy(true);
    setMeetingFailed(false);
    setMeetingResult("");
    const seq = ++meetingSeqRef.current;
    const payload: MeetingSettingsUpdate = meetingClearRequested
      ? { enabled: false, clear_api_key: true }
      : {
          enabled: meetingEnabled,
          ...(meetingKey ? { api_key: meetingKey } : {}),
        };
    const wasClear = meetingClearRequested;
    wipeMeetingKeyInput(true);
    try {
      const next = await api<MeetingSettings>("/settings/meetings", {
        method: "PUT",
        body: payload,
      });
      if (!mountedRef.current || seq !== meetingSeqRef.current) return;
      if (!isMeetingSettings(next)) {
        setMeetingFailed(true);
        setMeetingResult(t("meeting.saveUncertain"));
        return;
      }
      applyMeetingSaved(next);
      const message = wasClear ? t("meeting.removed") : t("meeting.saved");
      setMeetingResult(message);
      onNotify(message);
      onSaved?.();
    } catch (err) {
      if (!mountedRef.current || seq !== meetingSeqRef.current) return;
      if (apiStatus(err) === 403) setMeetingForbidden(true);
      if (apiStatus(err) === 404) setMeetingDeploymentDisabled(true);
      setMeetingFailed(true);
      setMeetingResult(meetingErrorText(err));
    } finally {
      if (mountedRef.current && seq === meetingSeqRef.current) {
        setMeetingBusy(false);
        wipeMeetingKeyInput(true);
      }
    }
  }

  function cancelMeetingEdit() {
    if (meetingSaved) applyMeetingSaved(meetingSaved);
    else wipeMeetingKeyInput(true);
    setMeetingFailed(false);
    setMeetingResult("");
  }

  if (loading && meetingLoading) {
    return (
      <section className="voice-settings" aria-busy="true">
        <p className="voice-loading" role="status">
          {t("voice.loading")}
        </p>
      </section>
    );
  }

  if (forbidden && meetingForbidden) {
    return (
      <section className="voice-settings" data-voice-forbidden="true">
        <p className="voice-owner-only" role="status">
          {t("voice.ownerOnly")}
        </p>
      </section>
    );
  }

  const keyBadge = apiKey
    ? t("voice.keyReplace")
    : saved?.api_key_present
      ? t("voice.keySaved")
      : t("voice.keyNotSet");
  const bannerTone = clearRequested
    ? "is-warning"
    : !saved?.enabled
      ? "is-off"
      : saved.api_key_present && !saved.api_key_readable
        ? "is-warning"
        : saved.api_key_present && saved.base_url && saved.model
          ? "is-ready"
          : "is-off";
  const bannerText = !saved
    ? ""
    : !saved.enabled
      ? t("voice.statusOff")
      : saved.api_key_present && !saved.api_key_readable
        ? t("voice.credentialUnreadable")
        : saved.api_key_present && saved.base_url && saved.model
          ? t("voice.statusReady")
          : t("voice.statusIncomplete");

  const meetingKeyBadge = meetingKey
    ? t("meeting.keyReplace")
    : meetingSaved?.api_key_present
      ? t("meeting.keySaved")
      : t("meeting.keyNotSet");
  const meetingBannerTone = meetingClearRequested
    ? "is-warning"
    : !meetingSaved?.enabled
      ? "is-off"
      : meetingSaved.api_key_present && !meetingSaved.api_key_readable
        ? "is-warning"
        : meetingSaved.api_key_present
          ? "is-ready"
          : "is-off";
  const meetingBannerText = !meetingSaved
    ? ""
    : !meetingSaved.enabled
      ? t("meeting.statusOff")
      : meetingSaved.api_key_present && !meetingSaved.api_key_readable
        ? t("meeting.credentialUnreadable")
        : meetingSaved.api_key_present
          ? t("meeting.statusReady")
          : t("meeting.statusIncomplete");

  return (
    <div className="voice-settings" data-audio-settings="true">
      <div className="voice-intro">
        <h3 tabIndex={-1} data-setting-id="voice.config">
          {t("voice.heading")}
        </h3>
        <p className="share-desc">{t("voice.description")}</p>
      </div>

      {forbidden ? (
        <p className="voice-owner-only" role="status">
          {t("voice.ownerOnly")}
        </p>
      ) : loading ? (
        <p className="voice-loading" role="status">
          {t("voice.loading")}
        </p>
      ) : !saved ? (
        <p className="voice-error" role="alert">
          {result || t("voice.loadFailed")}
        </p>
      ) : (
        <form className="voice-form" onSubmit={(e) => void submit(e)} noValidate>
          <h4 className="audio-subheading">{t("meeting.tabDictation")}</h4>
          <div
            className={"voice-banner " + bannerTone}
            role="status"
            data-voice-enabled={String(saved.enabled)}
            data-voice-readable={String(saved.api_key_readable)}
          >
            <b>{t("voice.statusHeading")}</b>
            <p>{bannerText}</p>
          </div>

          <div className="set voice-toggle-row">
            <div>
              <b>{t("voice.enabled")}</b>
              <p>{t("voice.enabledDescription")}</p>
            </div>
            <Switch.Root
              className="switch"
              checked={enabled}
              disabled={busy || clearRequested}
              aria-label={t("voice.enabled")}
              data-voice-toggle="true"
              onCheckedChange={(checked) => {
                setEnabled(Boolean(checked));
                setFailed(false);
                setResult("");
              }}
            />
          </div>

          <div className="voice-grid">
            <label className="voice-field voice-field-wide">
              <span>{t("voice.baseUrlLabel")}</span>
              <input
                className="field"
                type="url"
                inputMode="url"
                aria-label={t("voice.baseUrlLabel")}
                value={baseUrl}
                maxLength={2048}
                autoComplete="off"
                spellCheck={false}
                disabled={busy || clearRequested}
                placeholder={t("voice.baseUrlPlaceholder")}
                onChange={(e) => {
                  setBaseUrl(e.target.value);
                  wipeKeyInput(true);
                  setFailed(false);
                  setResult("");
                }}
              />
              <small>{t("voice.baseUrlHint")}</small>
            </label>
            <label className="voice-field">
              <span>{t("voice.modelLabel")}</span>
              <input
                className="field"
                aria-label={t("voice.modelLabel")}
                value={model}
                maxLength={128}
                autoComplete="off"
                spellCheck={false}
                disabled={busy || clearRequested}
                placeholder={t("voice.modelPlaceholder")}
                onChange={(e) => {
                  setModel(e.target.value);
                  setFailed(false);
                  setResult("");
                }}
              />
              <small>{t("voice.modelHint")}</small>
            </label>
            <label className="voice-field">
              <span>{t("voice.languageLabel")}</span>
              <select
                className="field"
                aria-label={t("voice.languageLabel")}
                value={language}
                disabled={busy || clearRequested}
                onChange={(e) => {
                  setLanguage(e.target.value as VoiceLanguage);
                  setFailed(false);
                  setResult("");
                }}
              >
                <option value="auto">{t("voice.languageAuto")}</option>
                <option value="ko">{t("voice.languageKo")}</option>
                <option value="en">{t("voice.languageEn")}</option>
              </select>
              <small>{t("voice.languageHint")}</small>
            </label>
            <div className="voice-field voice-field-wide">
              <label htmlFor="voice-api-key">{t("voice.keyLabel")}</label>
              <div className="voice-key-row">
                <input
                  id="voice-api-key"
                  ref={(node) => {
                    if (node) keyInputRef.current = node;
                  }}
                  className="field"
                  type="password"
                  autoComplete="new-password"
                  spellCheck={false}
                  aria-label={t("voice.keyLabel")}
                  value={apiKey}
                  maxLength={512}
                  disabled={busy || clearRequested}
                  placeholder={
                    saved.api_key_present
                      ? t("voice.keyPlaceholderSaved")
                      : t("voice.keyPlaceholderEmpty")
                  }
                  onChange={(e) => {
                    setApiKey(e.target.value);
                    setFailed(false);
                    setResult("");
                  }}
                />
                <span className="voice-key-badge" data-voice-key-state={keyBadge}>
                  {keyBadge}
                </span>
              </div>
              <div className="voice-key-actions">
                <button
                  type="button"
                  className="btn line"
                  disabled={busy || clearRequested}
                  onClick={() => keyInputRef.current?.focus()}
                >
                  {t("voice.replaceKey")}
                </button>
                <button
                  type="button"
                  className="btn line"
                  disabled={busy || clearRequested || !apiKey}
                  onClick={() => {
                    wipeKeyInput(true);
                    setFailed(false);
                    setResult("");
                    keyInputRef.current?.focus();
                  }}
                >
                  {t("voice.clearKey")}
                </button>
                {saved.api_key_present && (
                  <button
                    type="button"
                    className="btn line"
                    disabled={busy || (!clearRequested && enabled)}
                    title={enabled && !clearRequested ? t("voice.disabledClearHint") : undefined}
                    data-voice-remove-key="true"
                    onClick={() => {
                      if (clearRequested) {
                        applySaved(saved);
                      } else {
                        setClearRequested(true);
                        wipeKeyInput(true);
                      }
                      setFailed(false);
                      setResult("");
                    }}
                  >
                    {clearRequested ? t("voice.keepStoredKey") : t("voice.removeStoredKey")}
                  </button>
                )}
              </div>
              <small>{t("voice.keyHint")}</small>
              {saved.api_key_present && !saved.api_key_readable && (
                <p className="voice-note is-warning" role="note">
                  {t("voice.unreadableHint")}
                </p>
              )}
              {saved.api_key_present && enabled && !clearRequested && (
                <p className="voice-note" role="note">
                  {t("voice.disabledClearHint")}
                </p>
              )}
              {clearRequested && (
                <p className="voice-note is-warning" role="note">
                  {t("voice.removeStoredKeyHint")} · {t("voice.clearReady")}
                </p>
              )}
              {saved.needs_rotation && (
                <p className="voice-note" role="note">
                  {t("voice.needsRotation")}
                </p>
              )}
            </div>
          </div>

          {clientError && (
            <p className="voice-inline-error" role="alert">
              {clientError}
            </p>
          )}
          {result && (
            <p
              className={failed ? "voice-error" : "voice-success"}
              role={failed ? "alert" : "status"}
            >
              {result}
            </p>
          )}

          <div className="voice-actions">
            <button
              type="submit"
              className="btn pri"
              disabled={busy || loading || forbidden || Boolean(clientError)}
            >
              {busy ? t("voice.saving") : t("voice.save")}
            </button>
            <p className="voice-footnote">{t("voice.noLiveCallNote")}</p>
          </div>
        </form>
      )}

      <div
        className="meeting-settings"
        data-meeting-settings="true"
        data-meeting-deployment-disabled={meetingDeploymentDisabled ? "true" : "false"}
      >
        <h4 className="audio-subheading">{t("meeting.settingsHeading")}</h4>
        <p className="share-desc">{t("meeting.settingsDescription")}</p>
        {meetingForbidden ? (
          <p className="meeting-owner-only" role="status">
            {t("meeting.ownerOnly")}
          </p>
        ) : meetingLoading ? (
          <p className="meeting-loading" role="status">
            {t("meeting.loading")}
          </p>
        ) : meetingDeploymentDisabled ? (
          <div className="meeting-banner is-warning" role="status" data-meeting-deployment="true">
            <b>{t("meeting.statusHeading")}</b>
            <p>{t("meeting.deploymentDisabled")}</p>
          </div>
        ) : !meetingSaved ? (
          <p className="meeting-error" role="alert">
            {meetingResult || t("meeting.loadFailed")}
          </p>
        ) : (
          <div className="meeting-form" role="group" aria-label={t("meeting.settingsHeading")}>
            <div
              className={"meeting-banner " + meetingBannerTone}
              role="status"
              data-meeting-enabled={String(meetingSaved.enabled)}
              data-meeting-readable={String(meetingSaved.api_key_readable)}
              data-meeting-config-version={
                meetingSaved.config_version === null ? "" : String(meetingSaved.config_version)
              }
            >
              <b>{t("meeting.statusHeading")}</b>
              <p>{meetingBannerText}</p>
            </div>

            <div className="meeting-provider" role="note">
              <b>{t("meeting.providerLabel")}</b>
              <p>{t("meeting.providerValue")}</p>
              <p>
                {t("meeting.languageLabel")}: {t("meeting.languageValue")}
              </p>
            </div>

            <div className="set meeting-toggle-row">
              <div>
                <b>{t("meeting.enabled")}</b>
                <p>{t("meeting.enabledDescription")}</p>
              </div>
              <Switch.Root
                className="switch"
                checked={meetingEnabled}
                disabled={meetingBusy || meetingClearRequested}
                aria-label={t("meeting.enabled")}
                data-meeting-toggle="true"
                onCheckedChange={(checked) => {
                  setMeetingEnabled(Boolean(checked));
                  setMeetingFailed(false);
                  setMeetingResult("");
                }}
              />
            </div>

            <div className="meeting-grid">
              <div className="meeting-field meeting-field-wide">
                <label htmlFor="meeting-api-key">{t("meeting.keyLabel")}</label>
                <div className="meeting-key-row">
                  <input
                    id="meeting-api-key"
                    ref={(node) => {
                      if (node) meetingKeyInputRef.current = node;
                    }}
                    className="field"
                    type="password"
                    autoComplete="new-password"
                    spellCheck={false}
                    aria-label={t("meeting.keyLabel")}
                    value={meetingKey}
                    maxLength={512}
                    disabled={meetingBusy || meetingClearRequested}
                    placeholder={
                      meetingSaved.api_key_present
                        ? t("meeting.keyPlaceholderSaved")
                        : t("meeting.keyPlaceholderEmpty")
                    }
                    onChange={(e) => {
                      setMeetingKey(e.target.value);
                      setMeetingFailed(false);
                      setMeetingResult("");
                    }}
                  />
                  <span className="meeting-key-badge" data-meeting-key-state={meetingKeyBadge}>
                    {meetingKeyBadge}
                  </span>
                </div>
                <div className="meeting-key-actions">
                  <button
                    type="button"
                    className="btn line"
                    disabled={meetingBusy || meetingClearRequested}
                    onClick={() => meetingKeyInputRef.current?.focus()}
                  >
                    {t("meeting.replaceKey")}
                  </button>
                  <button
                    type="button"
                    className="btn line"
                    disabled={meetingBusy || meetingClearRequested || !meetingKey}
                    onClick={() => {
                      wipeMeetingKeyInput(true);
                      setMeetingFailed(false);
                      setMeetingResult("");
                      meetingKeyInputRef.current?.focus();
                    }}
                  >
                    {t("meeting.clearKey")}
                  </button>
                  {meetingSaved.api_key_present && (
                    <button
                      type="button"
                      className="btn line"
                      disabled={meetingBusy || (!meetingClearRequested && meetingEnabled)}
                      title={
                        meetingEnabled && !meetingClearRequested
                          ? t("meeting.disabledClearHint")
                          : undefined
                      }
                      data-meeting-remove-key="true"
                      onClick={() => {
                        if (meetingClearRequested) {
                          applyMeetingSaved(meetingSaved);
                        } else {
                          setMeetingClearRequested(true);
                          wipeMeetingKeyInput(true);
                        }
                        setMeetingFailed(false);
                        setMeetingResult("");
                      }}
                    >
                      {meetingClearRequested
                        ? t("meeting.keepStoredKey")
                        : t("meeting.removeStoredKey")}
                    </button>
                  )}
                </div>
                <small>{t("meeting.keyHint")}</small>
                {meetingSaved.api_key_present && !meetingSaved.api_key_readable && (
                  <p className="meeting-note is-warning" role="note">
                    {t("meeting.unreadableHint")}
                  </p>
                )}
                {meetingSaved.api_key_present && meetingEnabled && !meetingClearRequested && (
                  <p className="meeting-note" role="note">
                    {t("meeting.disabledClearHint")}
                  </p>
                )}
                {meetingClearRequested && (
                  <p className="meeting-note is-warning" role="note">
                    {t("meeting.removeStoredKeyHint")} · {t("meeting.clearReady")}
                  </p>
                )}
                {meetingSaved.needs_rotation && (
                  <p className="meeting-note" role="note">
                    {t("meeting.needsRotation")}
                  </p>
                )}
              </div>
            </div>

            {meetingClientError && (
              <p className="meeting-inline-error" role="alert">
                {meetingClientError}
              </p>
            )}
            {meetingResult && (
              <p
                className={meetingFailed ? "meeting-error" : "meeting-success"}
                role={meetingFailed ? "alert" : "status"}
              >
                {meetingResult}
              </p>
            )}

            <div className="meeting-actions">
              <button
                type="button"
                className="btn pri"
                data-meeting-save="true"
                disabled={
                  meetingBusy || meetingLoading || meetingForbidden || Boolean(meetingClientError)
                }
                onClick={() => void submitMeeting()}
              >
                {meetingBusy ? t("meeting.saving") : t("meeting.save")}
              </button>
              <button
                type="button"
                className="btn line"
                data-meeting-cancel="true"
                disabled={meetingBusy}
                onClick={cancelMeetingEdit}
              >
                {t("meeting.cancel")}
              </button>
              <p className="meeting-footnote">{t("meeting.noLiveCallNote")}</p>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
