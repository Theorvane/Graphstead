import React, { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  AdoptionConfirmRequest,
  AdoptionConfirmResult,
  AdoptionPreviewProposal,
  AdoptionPreviewResponse,
  AdoptionPreviewSource,
  ManualAnnotations,
  WikiClient,
} from "../contracts/wiki";

type DiffKind = "meta" | "remove" | "add" | "context";

interface DiffRow {
  kind: DiffKind;
  text: string;
}

export interface KnowledgeAdoptionPreviewProps {
  api?: WikiClient;
  preview: AdoptionPreviewResponse | null;
  unavailable?: boolean;
  stale?: boolean;
  currentRevision?: number;
  onConfirm?: (
    request: AdoptionConfirmRequest,
  ) => Promise<AdoptionConfirmResult | void> | AdoptionConfirmResult | void;
  onConfirmed?: (result: AdoptionConfirmResult, request: AdoptionConfirmRequest) => void;
  onNotify?: (message: string) => void;
  onDismiss?: () => void;
}

function parseDiffRows(diff: string): DiffRow[] {
  if (!diff) return [];
  const rows: DiffRow[] = [];
  let inHunk = false;
  for (const line of diff.split(/\r?\n/)) {
    if (!inHunk && (line.startsWith("--- ") || line.startsWith("+++ "))) {
      rows.push({ kind: "meta", text: line });
    } else if (line.startsWith("@@")) {
      inHunk = true;
      rows.push({ kind: "meta", text: line });
    } else if (line.startsWith("-")) {
      rows.push({ kind: "remove", text: line.slice(1) });
    } else if (line.startsWith("+")) {
      rows.push({ kind: "add", text: line.slice(1) });
    } else if (line.startsWith(" ")) {
      rows.push({ kind: "context", text: line.slice(1) });
    } else {
      rows.push({ kind: inHunk ? "context" : "meta", text: line });
    }
  }
  return rows;
}

function visibleSources(preview: AdoptionPreviewResponse | null): AdoptionPreviewSource[] {
  if (!preview?.accessible_sources) return [];
  return preview.accessible_sources.filter((source) => {
    if (source.restricted === true || source.accessible !== true) return false;
    return typeof source.title === "string" && source.title.trim().length > 0;
  });
}

function errorStatus(err: unknown): number {
  return err && typeof err === "object" && "status" in err
    ? Number((err as { status?: unknown }).status) || 0
    : 0;
}

function errorCode(err: unknown): string {
  return err instanceof Error ? err.message : "";
}

function digestFor(proposal: AdoptionPreviewProposal | null): string {
  const value = proposal?.confirmation_digest;
  return typeof value === "string" ? value.trim() : "";
}

function expectedRevisionFor(proposal: AdoptionPreviewProposal | null): number | null {
  const value = proposal?.expected_revision;
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function proposalKeyFor(proposal: AdoptionPreviewProposal | null): string {
  if (!proposal) return "";
  const digest = digestFor(proposal);
  const revision = expectedRevisionFor(proposal);
  if (!digest || revision === null) return "";
  return [
    proposal.canonical_target_note_id,
    proposal.derived_artifact_id,
    digest,
    String(revision),
  ].join(":");
}

function annotationValues(values: string[] | undefined): string {
  return values && values.length ? values.join(", ") : "";
}

function manualAnnotationSummary(annotations: ManualAnnotations | undefined) {
  if (!annotations) return null;
  const tags = annotationValues(annotations.tags);
  const categories = annotationValues(annotations.categories);
  if (!tags && !categories) return null;
  return { tags, categories };
}

export function KnowledgeAdoptionPreview({
  api,
  preview,
  unavailable = false,
  stale = false,
  currentRevision,
  onConfirm,
  onConfirmed,
  onNotify,
  onDismiss,
}: KnowledgeAdoptionPreviewProps) {
  const { t } = useTranslation();
  const ids = useId().replace(/:/g, "");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [success, setSuccess] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [serverUnavailable, setServerUnavailable] = useState(false);
  const [forbidden, setForbidden] = useState(false);
  const [staleError, setStaleError] = useState(false);
  const [, setInFlightVersion] = useState(0);
  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const inFlightKeysRef = useRef<Set<string>>(new Set());

  const proposal = preview?.proposal ?? null;
  const confirmationDigest = digestFor(proposal);
  const expectedRevision = expectedRevisionFor(proposal);
  const proposalKey = proposalKeyFor(proposal);
  const proposalIdentity = proposal
    ? [
        proposal.derived_artifact_id,
        proposal.derived_artifact_version,
        proposal.canonical_target_note_id,
        confirmationDigest,
        expectedRevision ?? "",
      ].join(":")
    : "";
  const activeIdentityRef = useRef(proposalIdentity);
  const activeKeyRef = useRef(proposalKey);
  activeKeyRef.current = proposalKey;
  if (activeIdentityRef.current !== proposalIdentity) {
    activeIdentityRef.current = proposalIdentity;
    requestSeqRef.current += 1;
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
      inFlightKeysRef.current.clear();
    };
  }, []);

  useEffect(() => {
    setConfirmed(false);
    setBusy(false);
    setSuccess(false);
    setErrorMessage("");
    setServerUnavailable(false);
    setForbidden(false);
    setStaleError(false);
  }, [proposalIdentity]);

  if (!preview && !unavailable) return null;

  if (unavailable || serverUnavailable) {
    return (
      <section
        className="adoption-preview"
        aria-labelledby={`${ids}-heading`}
        data-adoption-state="disabled"
        data-adoption-disabled="true"
        data-adoption-unavailable={String(serverUnavailable)}
      >
        <div className="adoption-header">
          <h4 id={`${ids}-heading`}>{t("adoption.heading")}</h4>
          <p>{t("adoption.description")}</p>
        </div>
        <div className="adoption-banner is-off" role={serverUnavailable ? "alert" : "status"}>
          <b>{t("adoption.unavailableHeading")}</b>
          <p>{serverUnavailable ? t("adoption.unavailable404") : t("adoption.unavailableBody")}</p>
        </div>
      </section>
    );
  }

  if (!preview) return null;
  if (!proposal) return null;

  const revisionMismatch =
    typeof currentRevision === "number" &&
    expectedRevision !== null &&
    currentRevision !== expectedRevision;
  const isStale = stale || staleError || revisionMismatch;
  const safeProposal =
    proposal.requires_human_confirmation === true &&
    proposal.automatic_write_allowed === false &&
    proposal.manual_annotations_untouched === true;
  const missingRequirements = !confirmationDigest || expectedRevision === null || !safeProposal;
  const dispatchAvailable = Boolean(api || onConfirm);
  const disabled = !dispatchAvailable || missingRequirements || forbidden;
  const inFlightForCurrent = proposalKey.length > 0 && inFlightKeysRef.current.has(proposalKey);
  const pending = busy || inFlightForCurrent;
  const canConfirm = Boolean(
    proposal &&
      confirmationDigest &&
      expectedRevision !== null &&
      safeProposal &&
      dispatchAvailable &&
      proposalKey &&
      !pending &&
      !inFlightForCurrent &&
      !isStale &&
      !forbidden &&
      confirmed,
  );

  const sources = visibleSources(preview);
  const diffRows = parseDiffRows(proposal.unified_diff);
  const removedLines = diffRows
    .filter((row) => row.kind === "remove")
    .map((row) => row.text)
    .join("\n");
  const addedLines = diffRows
    .filter((row) => row.kind === "add")
    .map((row) => row.text)
    .join("\n");
  const canonicalText =
    preview.canonical_markdown !== undefined ? preview.canonical_markdown : removedLines;
  const proposedText =
    preview.proposed_markdown !== undefined ? preview.proposed_markdown : addedLines;
  const annotations = manualAnnotationSummary(preview.manual_annotations);
  const state = pending ? "pending" : isStale ? "stale" : forbidden ? "forbidden" : "ready";

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!proposal || !canConfirm || expectedRevision === null) return;
    if (!proposalKey || inFlightKeysRef.current.has(proposalKey)) return;
    inFlightKeysRef.current.add(proposalKey);
    const requestKey = proposalKey;
    const requestSeq = ++requestSeqRef.current;
    const requestIdentity = proposalIdentity;
    const requestIsActive = () =>
      mountedRef.current &&
      requestSeqRef.current === requestSeq &&
      activeIdentityRef.current === requestIdentity;
    setBusy(true);
    setSuccess(false);
    setErrorMessage("");
    const request: AdoptionConfirmRequest = {
      derived_artifact_id: proposal.derived_artifact_id,
      derived_artifact_version: proposal.derived_artifact_version,
      canonical_target_note_id: proposal.canonical_target_note_id,
      expected_revision: expectedRevision,
      confirmation_digest: confirmationDigest,
      mode: proposal.mode,
      human_confirmed: true,
      auto_apply: false,
      modify_manual_annotations: false,
    };
    try {
      let result: AdoptionConfirmResult = {};
      if (api) {
        result = await api<AdoptionConfirmResult>("/knowledge/adoptions/confirm", {
          method: "POST",
          body: request,
        });
      } else if (onConfirm) {
        result = (await onConfirm(request)) ?? {};
      }
      if (!requestIsActive()) return;
      setConfirmed(false);
      setSuccess(true);
      onNotify?.(t("adoption.confirmedStatus"));
      onConfirmed?.(result, request);
    } catch (err) {
      if (!requestIsActive()) return;
      const status = errorStatus(err);
      const code = errorCode(err);
      if (status === 404 || code === "adoption_unavailable") {
        setServerUnavailable(true);
        setErrorMessage(t("adoption.unavailable404"));
      } else if (status === 403 || code === "write_denied") {
        setForbidden(true);
        setErrorMessage(t("adoption.confirmForbidden"));
      } else if (
        status === 409 ||
        code === "precondition_stale" ||
        code === "confirmation_digest_mismatch"
      ) {
        setStaleError(true);
        setErrorMessage(
          code === "confirmation_digest_mismatch"
            ? t("adoption.confirmConflict")
            : t("adoption.confirmStale"),
        );
      } else {
        setErrorMessage(t("adoption.confirmFailed"));
      }
    } finally {
      inFlightKeysRef.current.delete(requestKey);
      if (requestIsActive()) setBusy(false);
      if (mountedRef.current && activeKeyRef.current === requestKey) {
        setInFlightVersion((value) => value + 1);
      }
    }
  }

  return (
    <section
      className="adoption-preview"
      aria-labelledby={`${ids}-heading`}
      data-adoption-state={state}
      data-adoption-disabled={String(disabled)}
      data-adoption-stale={String(isStale)}
      data-adoption-pending={String(pending)}
      data-adoption-confirmed={String(confirmed)}
      data-adoption-unavailable={String(serverUnavailable)}
    >
      <div className="adoption-header">
        <h4 id={`${ids}-heading`}>{t("adoption.heading")}</h4>
        <p>{t("adoption.description")}</p>
        {onDismiss && (
          <button type="button" className="btn line adoption-dismiss" onClick={onDismiss}>
            {t("common.close")}
          </button>
        )}
      </div>

      <section
        className="adoption-notice adoption-permissions"
        role="note"
        aria-label={t("adoption.permissionsLabel")}
        data-adoption-permissions="source-inherited"
      >
        <h5>{t("adoption.permissionsLabel")}</h5>
        <p>{t("adoption.permissionsBody")}</p>
        <b>{t("adoption.inheritedSources")}</b>
        {sources.length > 0 ? (
          <ul className="adoption-source-list" data-adoption-source-access="accessible">
            {sources.map((source) => (
              <li key={source.note_id} data-source-id={source.note_id}>
                {source.title}
              </li>
            ))}
          </ul>
        ) : (
          <p className="adoption-muted">{t("adoption.noAccessibleSources")}</p>
        )}
        <p className="adoption-muted">{t("adoption.restrictedHidden")}</p>
      </section>

      {isStale && (
        <div className="adoption-banner is-stale" role="alert" data-adoption-stale-banner="true">
          <b>{t("adoption.staleBanner")}</b>
          {revisionMismatch && expectedRevision !== null && typeof currentRevision === "number" && (
            <p>
              {t("adoption.staleTargetMismatch", {
                expected: expectedRevision,
                current: currentRevision,
              })}
            </p>
          )}
        </div>
      )}

      <div className="adoption-target">
        <span>{t("adoption.targetHeading")}</span>
        <b>{preview.target_title || t("adoption.targetUntitled")}</b>
        <small>
          {t("adoption.targetMeta", {
            title: preview.target_title || t("adoption.targetUntitled"),
            rev: expectedRevision ?? 0,
            mode: proposal.mode,
          })}
        </small>
      </div>

      <div className="adoption-diff-section">
        <h5>{t("adoption.diffHeading")}</h5>
        <p className="adoption-muted">{t("adoption.diffDescription")}</p>
        <div className="adoption-columns">
          <section
            className="adoption-column adoption-canonical"
            aria-label={t("adoption.canonicalHeading")}
            data-adoption-column="canonical"
          >
            <h6>{t("adoption.canonicalHeading")}</h6>
            {canonicalText.length > 0 ? (
              <pre data-adoption-canonical="true">{canonicalText}</pre>
            ) : (
              <p className="adoption-muted">{t("adoption.canonicalEmpty")}</p>
            )}
            <div className="adoption-manual" role="note" data-manual-annotations-untouched="true">
              <b>{t("adoption.manualHeading")}</b>
              <p>{t("adoption.manualBody", { rev: proposal.expected_manual_annotations_rev })}</p>
              {annotations && (
                <ul>
                  {annotations.tags && (
                    <li>
                      {t("adoption.manualTags")}: {annotations.tags}
                    </li>
                  )}
                  {annotations.categories && (
                    <li>
                      {t("adoption.manualCategories")}: {annotations.categories}
                    </li>
                  )}
                </ul>
              )}
            </div>
          </section>
          <section
            className="adoption-column adoption-derived"
            aria-label={t("adoption.derivedHeading")}
            data-adoption-column="derived"
          >
            <h6>{t("adoption.derivedHeading")}</h6>
            {proposedText.length > 0 ? (
              <pre data-adoption-proposed="true">{proposedText}</pre>
            ) : (
              <p className="adoption-muted">{t("adoption.derivedEmpty")}</p>
            )}
            <dl className="adoption-markers" aria-label={t("adoption.markersLabel")}>
              <div>
                <dt>
                  {t("adoption.markerBom", {
                    state: proposal.preserves_bom
                      ? t("adoption.markerPreserved")
                      : t("adoption.markerChanged"),
                  })}
                </dt>
              </div>
              <div>
                <dt>{t("adoption.markerLineEnding", { ending: proposal.line_ending })}</dt>
              </div>
              <div>
                <dt>
                  {t("adoption.markerFinalNewline", {
                    state: proposal.ends_with_newline
                      ? t("adoption.markerYes")
                      : t("adoption.markerNo"),
                  })}
                </dt>
              </div>
            </dl>
          </section>
        </div>
        <div className="adoption-unified" aria-label={t("adoption.diffHeading")}>
          {diffRows.length > 0 && (
            <ol className="adoption-diff-lines">
              {diffRows.map((row, index) => (
                <li key={`${index}-${row.kind}`} className={`adoption-line is-${row.kind}`}>
                  <span aria-hidden="true">
                    {row.kind === "add"
                      ? "+"
                      : row.kind === "remove"
                        ? "-"
                        : row.kind === "meta"
                          ? "@"
                          : " "}
                  </span>
                  <code>{row.text || " "}</code>
                </li>
              ))}
            </ol>
          )}
        </div>
      </div>

      <form className="adoption-confirm" onSubmit={(event) => void submit(event)} noValidate>
        <h5>{t("adoption.confirmHeading")}</h5>
        <p className="adoption-digest" data-adoption-digest={confirmationDigest}>
          <span>{t("adoption.digestLabel")}</span>
          <code>{confirmationDigest || "—"}</code>
        </p>
        <label className="adoption-check">
          <input
            type="checkbox"
            checked={confirmed}
            disabled={pending || disabled || isStale || missingRequirements}
            onChange={(event) => {
              setConfirmed(event.target.checked);
              setSuccess(false);
              setErrorMessage("");
            }}
          />
          <span>{t("adoption.confirmCheckbox")}</span>
        </label>
        <p className="adoption-muted">{t("adoption.confirmNote")}</p>
        {missingRequirements && (
          <p className="adoption-error" role="alert">
            {t("adoption.unsupported")}
          </p>
        )}
        {errorMessage && !missingRequirements && (
          <p className="adoption-error" role="alert">
            {errorMessage}
          </p>
        )}
        {success && (
          <p className="adoption-success" role="status">
            {t("adoption.confirmedStatus")}
          </p>
        )}
        <button type="submit" className="btn pri adoption-submit" disabled={!canConfirm}>
          {pending ? t("adoption.confirmPending") : t("adoption.confirmButton")}
        </button>
      </form>
    </section>
  );
}
