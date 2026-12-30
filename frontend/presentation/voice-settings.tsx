import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as Switch from "@radix-ui/react-switch";
import type {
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
  return err instanceof Error ? err.message : "";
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
  const mountedRef = useRef(true);
  const keyInputRef = useRef<HTMLInputElement | null>(null);
  const keyNodeRef = useRef<HTMLInputElement | null>(null);

  function wipeKeyInput(updateState = true) {
    const node = keyInputRef.current ?? keyNodeRef.current;
    if (node) {
      try {
        node.value = "";
      } catch {}
    }
    if (updateState) setApiKey("");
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

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const node = keyNodeRef.current ?? keyInputRef.current;
      if (node) {
        try {
          node.value = "";
        } catch {}
      }
      keyNodeRef.current = null;
    };
  }, []);

  useEffect(() => {
    return () => {
      const node = keyNodeRef.current ?? keyInputRef.current;
      if (node) {
        try {
          node.value = "";
        } catch {}
      }
      keyNodeRef.current = null;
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
    void api<VoiceSettings>("/settings/voice", { signal: controller.signal })
      .then((next) => {
        if (!active) return;
        applySaved(next);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!active) return;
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
    };
  }, [api, isOwner]);

  function errorText(err: unknown, context: "load" | "save" = "save"): string {
    if (apiStatus(err) === 403) return t("voice.ownerOnly");
    const key = ERROR_KEYS[apiDetail(err)];
    if (key) return t(key as never);
    return context === "load" ? t("voice.loadFailed") : t("voice.saveFailed");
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

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || loading || forbidden || !saved || clientError) return;
    setBusy(true);
    setFailed(false);
    setResult("");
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
      const next = await api("/settings/voice", {
        method: "PUT",
        body: payload,
      });
      if (!mountedRef.current) return;
      applySaved(next);
      const message = clearRequested ? t("voice.removed") : t("voice.saved");
      setResult(message);
      onNotify(message);
      onSaved?.();
    } catch (err) {
      if (!mountedRef.current) return;
      if (apiStatus(err) === 403) setForbidden(true);
      setFailed(true);
      setResult(errorText(err));
    } finally {
      if (mountedRef.current) {
        setBusy(false);
        wipeKeyInput(true);
      }
    }
  }

  if (loading) {
    return (
      <section className="voice-settings" aria-busy="true">
        <p className="voice-loading" role="status">
          {t("voice.loading")}
        </p>
      </section>
    );
  }

  if (forbidden) {
    return (
      <section className="voice-settings" data-voice-forbidden="true">
        <p className="voice-owner-only" role="status">
          {t("voice.ownerOnly")}
        </p>
      </section>
    );
  }

  if (!saved) {
    return (
      <section className="voice-settings">
        <p className="voice-error" role="alert">
          {result || t("voice.loadFailed")}
        </p>
      </section>
    );
  }

  const keyBadge = apiKey
    ? t("voice.keyReplace")
    : saved.api_key_present
      ? t("voice.keySaved")
      : t("voice.keyNotSet");
  const bannerTone = clearRequested
    ? "is-warning"
    : !saved.enabled
      ? "is-off"
      : saved.api_key_present && !saved.api_key_readable
        ? "is-warning"
        : saved.api_key_present && saved.base_url && saved.model
          ? "is-ready"
          : "is-off";
  const bannerText = !saved.enabled
    ? t("voice.statusOff")
    : saved.api_key_present && !saved.api_key_readable
      ? t("voice.credentialUnreadable")
      : saved.api_key_present && saved.base_url && saved.model
        ? t("voice.statusReady")
        : t("voice.statusIncomplete");

  return (
    <form className="voice-settings" onSubmit={(e) => void submit(e)} noValidate>
      <div className="voice-intro">
        <h3 tabIndex={-1} data-setting-id="voice.config">
          {t("voice.heading")}
        </h3>
        <p className="share-desc">{t("voice.description")}</p>
      </div>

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
                keyInputRef.current = node;
                if (node) keyNodeRef.current = node;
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
        <p className={failed ? "voice-error" : "voice-success"} role={failed ? "alert" : "status"}>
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
  );
}
