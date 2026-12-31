import React, { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { CollectionTemplate } from "../../contracts/collections";
import { Icon } from "../icon";
import { useIme } from "../properties/use-ime-commit";
import { translateCollectionError } from "../properties/use-catalog-draft";

/** New collection dialog. Defaults to blank without samples; templates are explicit. */
export function CreateCollectionPanel({
  onCreate,
  onClose,
}: {
  onCreate: (payload: {
    name: string;
    template: CollectionTemplate;
    description?: string;
    seed_samples?: boolean;
    create_documents?: boolean;
  }) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [template, setTemplate] = useState<CollectionTemplate>("blank");
  const [seedSamples, setSeedSamples] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ime = useIme();
  const busyRef = useRef(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (ime.composing.current || !name.trim() || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await onCreate({
        name: name.trim(),
        template,
        description: description.trim(),
        seed_samples: seedSamples,
        create_documents: true,
      });
      onClose();
    } catch (err) {
      setError(translateCollectionError(err, (key) => t(key as never)));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <form className="share-panel col-create-panel" onSubmit={submit}>
      <header className="col-dlg-head">
        <h2>{t("collections.createModalTitle")}</h2>
        <button type="button" className="btn icon" aria-label={t("common.close")} onClick={onClose}>
          <Icon name="x" />
        </button>
      </header>
      <label className="agent-field-label">
        <span>{t("collections.nameLabel")}</span>
        <input
          className="field"
          autoFocus
          required
          aria-label={t("collections.nameLabel")}
          placeholder={t("collections.namePlaceholder")}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onCompositionStart={ime.onCompositionStart}
          onCompositionEnd={ime.onCompositionEnd}
          onKeyDown={(e) => {
            if (e.key === "Enter" && ime.enterBlocked(e)) e.preventDefault();
          }}
        />
      </label>
      <label className="agent-field-label">
        <span>{t("collections.descriptionLabel")}</span>
        <input
          className="field"
          aria-label={t("collections.descriptionLabel")}
          placeholder={t("collections.descriptionPlaceholder")}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          onCompositionStart={ime.onCompositionStart}
          onCompositionEnd={ime.onCompositionEnd}
        />
      </label>
      <fieldset className="col-tpl-fieldset" aria-label={t("collections.templateLabel")}>
        <legend>{t("collections.templateLabel")}</legend>
        <div className="col-tpl-grid">
          {(
            [
              ["blank", "table", t("collections.tplBlank"), t("collections.tplBlankDesc")],
              ["tasks", "check", t("collections.tplTasks"), t("collections.tplTasksDesc")],
              ["wiki_hub", "book", t("collections.tplWikiHub"), t("collections.tplWikiHubDesc")],
            ] as const
          ).map(([key, symbol, title, desc]) => (
            <label
              key={key}
              className={"col-tpl-card" + (template === key ? " active" : "")}
              data-template={key}
            >
              <input
                type="radio"
                name="collection-template"
                value={key}
                checked={template === key}
                onChange={() => setTemplate(key)}
              />
              <span className="col-tpl-icon">
                <Icon name={symbol} />
              </span>
              <b>{title}</b>
              <span className="share-sub">{desc}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <label className="col-checkbox-line">
        <input
          type="checkbox"
          checked={seedSamples}
          onChange={(e) => setSeedSamples(e.target.checked)}
        />
        <span>
          <b>{t("collections.seedSamplesLabel")}</b>
          <span className="share-sub">{t("collections.seedSamplesHint")}</span>
        </span>
      </label>
      {error && (
        <div className="col-inline-error" role="alert" aria-live="assertive">
          {error}
        </div>
      )}
      <div className="col-dlg-actions">
        <button type="button" className="btn line" onClick={onClose} disabled={busy}>
          {t("common.cancel")}
        </button>
        <button type="submit" className="btn pri" disabled={busy || !name.trim()}>
          {t("common.create")}
        </button>
      </div>
    </form>
  );
}
