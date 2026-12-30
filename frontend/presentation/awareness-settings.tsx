import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as Switch from "@radix-ui/react-switch";
import type { AwarenessSettings, WikiClient } from "../contracts/wiki";
import type { AwarenessSaveResult, AwarenessSaveToken } from "./use-awareness";

export function AwarenessSettingsSection({
  api,
  onNotify,
  settings,
  loading,
  onBeginSave,
  onSaved,
  onReconcile,
}: {
  api: WikiClient;
  onNotify: (msg: string) => void;
  settings: AwarenessSettings | null;
  loading: boolean;
  onBeginSave: () => AwarenessSaveToken;
  onSaved: (next: AwarenessSettings, token: AwarenessSaveToken) => AwarenessSaveResult;
  onReconcile: (token: AwarenessSaveToken) => boolean;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [result, setResult] = useState("");
  const [optOut, setOptOut] = useState(settings?.opt_out ?? false);
  const mountedRef = useRef(true);
  const lastSavedKeyRef = useRef("");

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!settings) return;
    // Ignore read generations so an ordinary refresh preserves unsaved edits.
    const key = `${onBeginSave().key}:${settings.deployment_enabled}:${settings.opt_out}`;
    if (lastSavedKeyRef.current === key) return;
    lastSavedKeyRef.current = key;
    setOptOut(settings.opt_out);
  }, [settings, onBeginSave]);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || loading || !settings) return;
    setBusy(true);
    setFailed(false);
    setResult("");
    const token = onBeginSave();
    let saved: AwarenessSaveResult;
    try {
      const next = await api("/settings/awareness", {
        method: "PUT",
        body: { opt_out: optOut },
      });
      saved = onSaved(next, token);
    } catch {
      saved = { outcome: "invalid" };
    } finally {
      if (mountedRef.current) setBusy(false);
    }
    if (saved.outcome === "invalid") {
      if (!onReconcile(token) || !mountedRef.current) return;
      setFailed(true);
      setResult(t("awareness.saveFailed"));
      return;
    }
    if (saved.outcome === "ignored") return;
    if (saved.outcome === "superseded") {
      // Accept the reconciliation read even when it repeats the original values.
      if (mountedRef.current) lastSavedKeyRef.current = "";
      return;
    }
    onNotify(t("awareness.saved"));
    if (!mountedRef.current) return;
    setOptOut(saved.settings.opt_out);
    setResult(t("awareness.saved"));
  }

  if (loading && !settings) {
    return (
      <section className="awareness-settings" aria-busy="true">
        <p className="awareness-loading" role="status">
          {t("awareness.loading")}
        </p>
      </section>
    );
  }

  if (!settings) {
    return (
      <section className="awareness-settings">
        <p className="awareness-error" role="alert">
          {result || t("awareness.loadFailed")}
        </p>
      </section>
    );
  }

  return (
    <section className="awareness-settings">
      <div className="awareness-intro">
        <h3 tabIndex={-1} data-setting-id="general.awareness">
          {t("awareness.heading")}
        </h3>
        <p className="share-desc">{t("awareness.description")}</p>
      </div>

      <div
        className={"awareness-banner " + (settings.deployment_enabled ? "is-live" : "is-off")}
        role="status"
        data-awareness-deployment={String(settings.deployment_enabled)}
        data-awareness-scope={settings.scope}
      >
        <div className="awareness-banner-head">
          <b>{t("awareness.statusHeading")}</b>
          <span className="awareness-badge">
            {settings.deployment_enabled ? t("awareness.statusLive") : t("awareness.statusOff")}
          </span>
        </div>
        <p>
          {settings.deployment_enabled ? t("awareness.deploymentOn") : t("awareness.deploymentOff")}
        </p>
      </div>

      <form className="awareness-form" onSubmit={(e) => void submit(e)} noValidate>
        <div className="set awareness-toggle-row">
          <div>
            <b>{t("awareness.toggle")}</b>
            <p>{t("awareness.toggleDescription")}</p>
          </div>
          <Switch.Root
            className="switch"
            checked={!optOut}
            disabled={busy}
            aria-label={t("awareness.toggle")}
            aria-describedby="awareness-visibility-note"
            data-awareness-toggle="true"
            onCheckedChange={(checked) => {
              setOptOut(!checked);
              setFailed(false);
              setResult("");
            }}
          />
        </div>

        <p id="awareness-visibility-note" className="awareness-note" role="note">
          {t("awareness.visibilityNote")}
        </p>

        {result && (
          <p
            className={failed ? "awareness-error" : "awareness-success"}
            role={failed ? "alert" : "status"}
          >
            {result}
          </p>
        )}

        <div className="awareness-actions">
          <button type="submit" className="btn pri" disabled={busy || loading || !settings}>
            {busy ? t("awareness.saving") : t("awareness.save")}
          </button>
          <p className="awareness-footnote">{t("awareness.footnote")}</p>
        </div>
      </form>
    </section>
  );
}
