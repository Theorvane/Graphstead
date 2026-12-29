import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as Switch from "@radix-ui/react-switch";
import type { AwarenessSettings, WikiClient } from "../contracts/wiki";

export function AwarenessSettingsSection({
  api,
  onNotify,
}: {
  api: WikiClient;
  onNotify: (msg: string) => void;
}) {
  const { t } = useTranslation();
  const [saved, setSaved] = useState<AwarenessSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [result, setResult] = useState("");
  const [optOut, setOptOut] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    void api("/settings/awareness")
      .then((next) => {
        if (!active) return;
        setSaved(next);
        setOptOut(next.opt_out);
        setLoading(false);
      })
      .catch(() => {
        if (!active) return;
        setLoading(false);
        setFailed(true);
        setResult(t("awareness.loadFailed"));
      });
    return () => {
      active = false;
    };
  }, [api]);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || loading || !saved) return;
    setBusy(true);
    setFailed(false);
    setResult("");
    try {
      const next = await api("/settings/awareness", {
        method: "PUT",
        body: { opt_out: optOut },
      });
      if (!mountedRef.current) return;
      setSaved(next);
      setOptOut(next.opt_out);
      setResult(t("awareness.saved"));
      onNotify(t("awareness.saved"));
    } catch {
      if (!mountedRef.current) return;
      setFailed(true);
      setResult(t("awareness.saveFailed"));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  if (loading) {
    return (
      <section className="awareness-settings" aria-busy="true">
        <p className="awareness-loading" role="status">
          {t("awareness.loading")}
        </p>
      </section>
    );
  }

  if (!saved) {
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
        className={"awareness-banner " + (saved.deployment_enabled ? "is-live" : "is-off")}
        role="status"
        data-awareness-deployment={String(saved.deployment_enabled)}
        data-awareness-scope={saved.scope}
      >
        <div className="awareness-banner-head">
          <b>{t("awareness.statusHeading")}</b>
          <span className="awareness-badge">
            {saved.deployment_enabled ? t("awareness.statusLive") : t("awareness.statusOff")}
          </span>
        </div>
        <p>
          {saved.deployment_enabled ? t("awareness.deploymentOn") : t("awareness.deploymentOff")}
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
          <button type="submit" className="btn pri" disabled={busy || loading || !saved}>
            {busy ? t("awareness.saving") : t("awareness.save")}
          </button>
          <p className="awareness-footnote">{t("awareness.footnote")}</p>
        </div>
      </form>
    </section>
  );
}
