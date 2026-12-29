import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as Switch from "@radix-ui/react-switch";
import type {
  EmbeddingBackend,
  EmbeddingSettings,
  EmbeddingSettingsUpdate,
  WikiClient,
} from "../contracts/wiki";

const MINILM_MODEL = "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2";
const MINILM_DIMENSION = 384;

function apiStatus(err: unknown): number {
  return err && typeof err === "object" && "status" in err
    ? Number((err as { status?: unknown }).status) || 0
    : 0;
}

export function EmbeddingSettingsSection({
  api,
  isOwner = true,
  onNotify,
}: {
  api: WikiClient;
  isOwner?: boolean;
  onNotify: (msg: string) => void;
}) {
  const { t } = useTranslation();
  const [saved, setSaved] = useState<EmbeddingSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [forbidden, setForbidden] = useState(!isOwner);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [result, setResult] = useState("");
  const [backend, setBackend] = useState<EmbeddingBackend>("minilm");
  const [externalEnabled, setExternalEnabled] = useState(false);
  const [provider, setProvider] = useState("iamrouter");
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [dimension, setDimension] = useState("1024");
  const [apiKey, setApiKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [allowLoopback, setAllowLoopback] = useState(false);
  const mountedRef = useRef(true);
  const keyInputRef = useRef<HTMLInputElement | null>(null);

  function applySaved(next: EmbeddingSettings) {
    setSaved(next);
    setBackend(next.backend);
    setExternalEnabled(next.external_enabled);
    setProvider(next.backend === "external_api" ? next.provider : "iamrouter");
    setBaseUrl(next.backend === "external_api" ? next.base_url : "");
    setModel(next.backend === "external_api" ? next.model : "");
    setDimension(String(next.backend === "external_api" ? next.dimension : 1024));
    setAllowLoopback(next.allow_loopback);
    setApiKey("");
    setClearKey(false);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!isOwner) {
      setForbidden(true);
      setLoading(false);
      return;
    }
    let active = true;
    void api<EmbeddingSettings>("/settings/embedding")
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
        setResult(t("embedding.loadFailed"));
      });
    return () => {
      active = false;
    };
  }, [api, isOwner]);

  function errorText(err: unknown): string {
    const status = apiStatus(err);
    const msg = err instanceof Error ? err.message : "";
    if (status === 403) return t("embedding.ownerOnly");
    if (status === 503 || msg === "llm_encryption_key_unavailable") {
      return t("embedding.encryptionKeyUnavailable");
    }
    const known: Record<string, string> = {
      embedding_external_disabled: t("embedding.externalDisabledError"),
      embedding_api_key_required: t("embedding.keyRequiredError"),
      embedding_api_key_invalid: t("embedding.keyInvalidError"),
      embedding_dimension_invalid: t("embedding.dimensionInvalidError"),
      embedding_endpoint_blocked: t("embedding.endpointBlocked"),
      embedding_base_url_invalid: t("embedding.baseUrlInvalid"),
      embedding_provider_invalid: t("embedding.providerInvalid"),
      embedding_model_invalid: t("embedding.modelInvalid"),
      embedding_configuration_invalid: t("embedding.invalidConfiguration"),
    };
    return (
      known[msg] ||
      (msg && msg !== "Invalid embedding settings request" ? msg : t("embedding.saveFailed"))
    );
  }

  function chooseBackend(next: EmbeddingBackend) {
    if (busy || next === backend) return;
    setBackend(next);
    setFailed(false);
    setResult("");
    if (next === "minilm") {
      setExternalEnabled(false);
      setAllowLoopback(false);
    }
  }

  const isExternal = backend === "external_api";
  const clientError = !isExternal
    ? ""
    : !externalEnabled
      ? t("embedding.externalDisabledError")
      : clearKey && !apiKey.trim()
        ? t("embedding.keyRequiredError")
        : !saved?.api_key_present && !apiKey.trim()
          ? t("embedding.keyRequiredError")
          : !provider.trim() || !baseUrl.trim() || !model.trim()
            ? t("embedding.invalidConfiguration")
            : !/^[0-9]+$/.test(dimension.trim()) ||
                Number(dimension) < 1 ||
                Number(dimension) > 16384
              ? t("embedding.dimensionInvalidError")
              : "";

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || loading || forbidden || !saved) return;
    if (clientError) {
      setFailed(true);
      setResult(clientError);
      return;
    }
    setBusy(true);
    setFailed(false);
    setResult("");
    const payload: EmbeddingSettingsUpdate = isExternal
      ? {
          backend,
          external_enabled: externalEnabled,
          provider: provider.trim(),
          base_url: baseUrl.trim(),
          model: model.trim(),
          dimension: Number(dimension),
          allow_loopback: allowLoopback,
          ...(apiKey.trim() ? { api_key: apiKey } : {}),
          ...(clearKey && !apiKey.trim() ? { clear_api_key: true } : {}),
        }
      : {
          backend: "minilm",
          external_enabled: false,
          provider: "minilm",
          base_url: "",
          model: MINILM_MODEL,
          dimension: MINILM_DIMENSION,
          allow_loopback: false,
        };
    try {
      const next = await api("/settings/embedding", {
        method: "PUT",
        body: payload,
      });
      if (!mountedRef.current) return;
      applySaved(next);
      setResult(t("embedding.saved"));
      onNotify(t("embedding.saved"));
    } catch (err) {
      if (!mountedRef.current) return;
      if (apiStatus(err) === 403) setForbidden(true);
      setFailed(true);
      setResult(errorText(err));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  if (loading) {
    return (
      <section className="embedding-settings" aria-busy="true">
        <p className="embedding-loading" role="status">
          {t("embedding.loading")}
        </p>
      </section>
    );
  }

  if (forbidden) {
    return (
      <section className="embedding-settings" data-embedding-forbidden="true">
        <p className="embedding-owner-only" role="status">
          {t("embedding.ownerOnly")}
        </p>
      </section>
    );
  }

  if (!saved) {
    return (
      <section className="embedding-settings">
        <p className="embedding-error" role="alert">
          {result || t("embedding.loadFailed")}
        </p>
      </section>
    );
  }

  const keyBadge = apiKey.trim()
    ? t("embedding.apiKeyReplace")
    : clearKey
      ? t("embedding.apiKeyClear")
      : saved.api_key_present
        ? t("embedding.apiKeySaved")
        : t("embedding.apiKeyNotSet");

  return (
    <form className="embedding-settings" onSubmit={(e) => void submit(e)} noValidate>
      <div className="embedding-intro">
        <h3 tabIndex={-1} data-setting-id="embedding.config">
          {t("embedding.heading")}
        </h3>
        <p className="share-desc">{t("embedding.description")}</p>
      </div>

      <div
        className={
          "embedding-banner " + (saved.requires_generation_cutover ? "is-warning" : "is-compatible")
        }
        role="status"
        data-embedding-compatible={String(saved.active_generation_compatible)}
        data-embedding-cutover={String(saved.requires_generation_cutover)}
      >
        <b>{t("embedding.statusHeading")}</b>
        <p>
          {saved.requires_generation_cutover
            ? t("embedding.cutoverRequired")
            : saved.compatibility_reason === "no_active_generation"
              ? t("embedding.noActiveGeneration")
              : t("embedding.compatible")}
        </p>
      </div>

      <fieldset className="embedding-fieldset">
        <legend>{t("embedding.backendLabel")}</legend>
        <label className="embedding-radio">
          <input
            type="radio"
            name="embedding-backend"
            value="minilm"
            checked={backend === "minilm"}
            disabled={busy}
            onChange={() => chooseBackend("minilm")}
          />
          <span>
            <b>{t("embedding.backendLocal")}</b>
            <small>{t("embedding.localDescription")}</small>
          </span>
        </label>
        <label className="embedding-radio">
          <input
            type="radio"
            name="embedding-backend"
            value="external_api"
            checked={backend === "external_api"}
            disabled={busy}
            onChange={() => chooseBackend("external_api")}
          />
          <span>
            <b>{t("embedding.backendExternal")}</b>
            <small>{t("embedding.externalDescription")}</small>
          </span>
        </label>
      </fieldset>

      <div className="set embedding-toggle-row">
        <div>
          <b>{t("embedding.enableExternal")}</b>
          <p>{t("embedding.enableExternalDescription")}</p>
        </div>
        <Switch.Root
          className="switch"
          checked={isExternal && externalEnabled}
          disabled={busy || !isExternal}
          aria-label={t("embedding.enableExternal")}
          onCheckedChange={(checked) => {
            setExternalEnabled(Boolean(checked));
            setFailed(false);
            setResult("");
          }}
        />
      </div>

      {isExternal && (
        <div className="embedding-grid">
          <label className="embedding-field">
            <span>{t("embedding.providerLabel")}</span>
            <input
              className="field"
              aria-label={t("embedding.providerLabel")}
              value={provider}
              maxLength={64}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              placeholder={t("embedding.providerPlaceholder")}
              onChange={(e) => setProvider(e.target.value)}
            />
            <small>{t("embedding.providerHint")}</small>
          </label>
          <label className="embedding-field embedding-field-wide">
            <span>{t("embedding.baseUrlLabel")}</span>
            <input
              className="field"
              type="url"
              inputMode="url"
              aria-label={t("embedding.baseUrlLabel")}
              value={baseUrl}
              maxLength={2048}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              placeholder={t("embedding.baseUrlPlaceholder")}
              onChange={(e) => setBaseUrl(e.target.value)}
            />
            <small>{t("embedding.baseUrlHint")}</small>
          </label>
          <label className="embedding-field">
            <span>{t("embedding.modelLabel")}</span>
            <input
              className="field"
              aria-label={t("embedding.modelLabel")}
              value={model}
              maxLength={128}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              placeholder={t("embedding.modelPlaceholder")}
              onChange={(e) => setModel(e.target.value)}
            />
          </label>
          <label className="embedding-field">
            <span>{t("embedding.dimensionLabel")}</span>
            <input
              className="field"
              type="number"
              inputMode="numeric"
              min={1}
              max={16384}
              step={1}
              aria-label={t("embedding.dimensionLabel")}
              value={dimension}
              disabled={busy}
              onChange={(e) => setDimension(e.target.value)}
            />
            <small>{t("embedding.dimensionHint")}</small>
          </label>
          <div className="embedding-field embedding-field-wide">
            <label htmlFor="embedding-api-key">{t("embedding.apiKeyLabel")}</label>
            <div className="embedding-key-row">
              <input
                id="embedding-api-key"
                ref={keyInputRef}
                className="field"
                type="password"
                autoComplete="new-password"
                spellCheck={false}
                aria-label={t("embedding.apiKeyLabel")}
                value={apiKey}
                maxLength={512}
                disabled={busy}
                placeholder={
                  saved.api_key_present
                    ? t("embedding.apiKeyPlaceholderSaved")
                    : t("embedding.apiKeyPlaceholderEmpty")
                }
                onChange={(e) => {
                  setApiKey(e.target.value);
                  if (e.target.value.trim()) setClearKey(false);
                }}
              />
              <span
                className={"embedding-key-badge" + (clearKey ? " is-clear" : "")}
                data-embedding-key-state={keyBadge}
              >
                {keyBadge}
              </span>
            </div>
            <div className="embedding-key-actions">
              <button
                type="button"
                className="btn line"
                disabled={busy}
                onClick={() => keyInputRef.current?.focus()}
              >
                {t("embedding.replaceKey")}
              </button>
              <button
                type="button"
                className="btn line"
                disabled={busy || (!apiKey && !saved.api_key_present)}
                onClick={() => {
                  setApiKey("");
                  setClearKey(true);
                  keyInputRef.current?.focus();
                }}
              >
                {t("embedding.clearKey")}
              </button>
            </div>
            <small>{t("embedding.apiKeyHint")}</small>
          </div>
          <label className="embedding-check embedding-field-wide">
            <input
              type="checkbox"
              checked={allowLoopback}
              disabled={busy}
              onChange={(e) => setAllowLoopback(e.target.checked)}
            />
            <span>
              <b>{t("embedding.loopbackLabel")}</b>
              <small>{t("embedding.loopbackHint")}</small>
            </span>
          </label>
        </div>
      )}

      {clientError && (
        <p className="embedding-inline-error" role="alert">
          {clientError}
        </p>
      )}
      {result && (
        <p
          className={failed ? "embedding-error" : "embedding-success"}
          role={failed ? "alert" : "status"}
        >
          {result}
        </p>
      )}

      <div className="embedding-actions">
        <button type="submit" className="btn pri" disabled={busy || loading || forbidden}>
          {busy ? t("embedding.saving") : t("embedding.save")}
        </button>
        <p className="embedding-footnote">{t("embedding.noLiveCallNote")}</p>
      </div>
    </form>
  );
}
