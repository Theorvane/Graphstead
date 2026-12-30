import React, { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  AdoptionAudienceDiff,
  AdoptionAudienceScope,
  AdoptionConfirmRequest,
  AdoptionConfirmResult,
  AdoptionPreviewProposal,
  AdoptionPreviewResponse,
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
  targetTitle?: string;
  onConfirm?: (
    request: AdoptionConfirmRequest,
  ) => Promise<AdoptionConfirmResult | void> | AdoptionConfirmResult | void;
  onConfirmed?: (result: AdoptionConfirmResult, request: AdoptionConfirmRequest) => void;
  onNotify?: (message: string) => void;
  onDismiss?: () => void;
}

const SHA256_RE = /^[0-9a-f]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256_RE.test(value);
}

function isExpiry(value: unknown): value is string | null {
  if (value === null) return true;
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function validateAudienceScope(value: unknown): AdoptionAudienceScope | null {
  if (!isRecord(value)) return null;
  if (!isExpiry(value.expires)) return null;
  if (value.kind === "share_link") {
    if (
      (value.scope_type !== "note" && value.scope_type !== "workspace") ||
      (value.access_mode !== "public_read" && value.access_mode !== "invite") ||
      (value.role !== "viewer" && value.role !== "editor") ||
      (value.access_mode === "public_read" && value.role !== "viewer")
    ) {
      return null;
    }
    return value as unknown as AdoptionAudienceScope;
  }
  if (value.kind === "mcp_delegation") {
    if (
      (value.scope_type !== "notes" && value.scope_type !== "workspace") ||
      (value.role !== "viewer" && value.role !== "editor") ||
      !Array.isArray(value.scopes) ||
      value.scopes.length === 0 ||
      !value.scopes.every((scope) => scope === "read" || scope === "search" || scope === "links") ||
      new Set(value.scopes).size !== value.scopes.length
    ) {
      return null;
    }
    return value as unknown as AdoptionAudienceScope;
  }
  return null;
}

function validateAudienceDiff(value: unknown): AdoptionAudienceDiff | null {
  if (!isRecord(value)) return null;
  const sourceCommonReaders = value.source_common_readers;
  const targetReaders = value.target_readers;
  const addedReaders = value.added_readers;
  const addedEditors = value.added_editors;
  if (
    !isNonNegativeInt(sourceCommonReaders) ||
    !isNonNegativeInt(targetReaders) ||
    !isNonNegativeInt(addedReaders) ||
    !isNonNegativeInt(addedEditors) ||
    typeof value.public_read !== "boolean" ||
    !Array.isArray(value.added_link_scopes)
  ) {
    return null;
  }
  const scopes: AdoptionAudienceScope[] = [];
  for (const item of value.added_link_scopes) {
    const parsed = validateAudienceScope(item);
    if (!parsed) return null;
    scopes.push(parsed);
  }
  return {
    source_common_readers: sourceCommonReaders,
    target_readers: targetReaders,
    added_readers: addedReaders,
    added_editors: addedEditors,
    added_link_scopes: scopes,
    public_read: value.public_read,
  };
}

function validateProposal(value: unknown): AdoptionPreviewProposal | null {
  if (!isRecord(value)) return null;
  if (
    !isNonEmptyString(value.workspace_id) ||
    !isNonEmptyString(value.derived_artifact_id) ||
    !isPositiveInt(value.derived_artifact_version) ||
    !isSha256(value.derived_payload_sha256) ||
    !isNonEmptyString(value.generator_version) ||
    !isNonEmptyString(value.rule_version) ||
    !isNonEmptyString(value.schema_version) ||
    !isNonEmptyString(value.canonical_target_note_id) ||
    !isPositiveInt(value.expected_target_revision) ||
    !isPositiveInt(value.expected_revision) ||
    value.expected_target_revision !== value.expected_revision ||
    !isSha256(value.expected_target_body_sha256) ||
    !isNonNegativeInt(value.expected_manual_annotations_rev) ||
    (value.mode !== "append" && value.mode !== "replace_body") ||
    !isSha256(value.proposed_body_sha256) ||
    typeof value.unified_diff !== "string" ||
    !isSha256(value.diff_sha256) ||
    typeof value.preserves_bom !== "boolean" ||
    !isNonEmptyString(value.line_ending) ||
    typeof value.ends_with_newline !== "boolean" ||
    !Array.isArray(value.source_preconditions) ||
    !isPositiveInt(value.required_access_version) ||
    value.manual_annotations_untouched !== true ||
    value.requires_human_confirmation !== true ||
    value.automatic_write_allowed !== false ||
    value.sharing_policy_gate_pending !== false ||
    value.execution_status !== "confirmation_gated" ||
    !isSha256(value.proposal_digest) ||
    !isSha256(value.confirmation_digest) ||
    !isSha256(value.audience_diff_digest) ||
    typeof value.declassification_required !== "boolean"
  ) {
    return null;
  }
  const audienceDiff = validateAudienceDiff(value.audience_diff);
  if (!audienceDiff) return null;
  const computedDeclassification =
    audienceDiff.added_readers > 0 ||
    audienceDiff.added_editors > 0 ||
    audienceDiff.added_link_scopes.length > 0;
  if (
    computedDeclassification !== value.declassification_required ||
    audienceDiff.added_readers > audienceDiff.target_readers ||
    audienceDiff.added_editors > audienceDiff.target_readers
  ) {
    return null;
  }
  for (const source of value.source_preconditions) {
    if (
      !isRecord(source) ||
      !isNonEmptyString(source.note_id) ||
      !isPositiveInt(source.revision) ||
      !isSha256(source.body_sha256)
    ) {
      return null;
    }
  }
  return value as unknown as AdoptionPreviewProposal;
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

function errorStatus(err: unknown): number {
  return err && typeof err === "object" && "status" in err
    ? Number((err as { status?: unknown }).status) || 0
    : 0;
}

function errorCode(err: unknown): string {
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return err instanceof Error ? err.message : "";
}

function formatExpiry(expires: string, language: string): string {
  const ms = Date.parse(expires);
  if (!Number.isFinite(ms)) return expires;
  try {
    return new Date(ms).toLocaleString(language);
  } catch {
    return expires;
  }
}

export function KnowledgeAdoptionPreview({
  api,
  preview,
  unavailable = false,
  stale = false,
  currentRevision,
  targetTitle,
  onConfirm,
  onConfirmed,
  onNotify,
  onDismiss,
}: KnowledgeAdoptionPreviewProps) {
  const { t, i18n } = useTranslation();
  const ids = useId().replace(/:/g, "");
  const [humanConfirmed, setHumanConfirmed] = useState(false);
  const [declassificationConfirmed, setDeclassificationConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [success, setSuccess] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [serverUnavailable, setServerUnavailable] = useState(false);
  const [forbidden, setForbidden] = useState(false);
  const [invalidRequest, setInvalidRequest] = useState(false);
  const [staleError, setStaleError] = useState(false);
  const [, setInFlightVersion] = useState(0);
  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const inFlightKeysRef = useRef<Set<string>>(new Set());

  const rawProposal = preview && isRecord(preview) ? preview.proposal : null;
  const proposal = validateProposal(rawProposal);
  const proposalIdentity = proposal
    ? [
        proposal.derived_artifact_id,
        proposal.derived_artifact_version,
        proposal.canonical_target_note_id,
        proposal.confirmation_digest,
        proposal.expected_revision,
        proposal.audience_diff_digest,
        String(proposal.declassification_required),
        proposal.mode,
      ].join(":")
    : "";
  const proposalKey = proposalIdentity;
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
    setHumanConfirmed(false);
    setDeclassificationConfirmed(false);
    setBusy(false);
    setSuccess(false);
    setErrorMessage("");
    setServerUnavailable(false);
    setForbidden(false);
    setInvalidRequest(false);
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
        data-adoption-unavailable={String(serverUnavailable || unavailable)}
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

  if (!proposal) {
    return (
      <section
        className="adoption-preview"
        aria-labelledby={`${ids}-heading`}
        data-adoption-state="invalid"
        data-adoption-disabled="true"
        data-adoption-invalid="true"
        data-adoption-declassification-required="false"
      >
        <div className="adoption-header">
          <h4 id={`${ids}-heading`}>{t("adoption.heading")}</h4>
          <p>{t("adoption.description")}</p>
        </div>
        <div className="adoption-banner is-stale" role="alert">
          <b>{t("adoption.invalidPolicyHeading")}</b>
          <p>{t("adoption.invalidPolicy")}</p>
        </div>
      </section>
    );
  }

  const confirmationDigest = proposal.confirmation_digest;
  const expectedRevision = proposal.expected_revision;
  const declassificationRequired = proposal.declassification_required;
  const revisionMismatch =
    typeof currentRevision === "number" &&
    expectedRevision !== null &&
    currentRevision !== expectedRevision;
  const isStale = stale || staleError || revisionMismatch;
  const dispatchAvailable = Boolean(api || onConfirm);
  const disabled = !dispatchAvailable || forbidden || invalidRequest;
  const inFlightForCurrent = proposalKey.length > 0 && inFlightKeysRef.current.has(proposalKey);
  const pending = busy || inFlightForCurrent;
  const canConfirm = Boolean(
    proposal &&
      dispatchAvailable &&
      proposalKey &&
      !pending &&
      !inFlightForCurrent &&
      !isStale &&
      !forbidden &&
      !invalidRequest &&
      humanConfirmed &&
      (!declassificationRequired || declassificationConfirmed),
  );

  const diffRows = parseDiffRows(proposal.unified_diff);
  const removedLines = diffRows
    .filter((row) => row.kind === "remove")
    .map((row) => row.text)
    .join("\n");
  const addedLines = diffRows
    .filter((row) => row.kind === "add")
    .map((row) => row.text)
    .join("\n");
  const canonicalText = removedLines;
  const proposedText = addedLines;
  const targetLabel = targetTitle || t("adoption.targetUntitled");
  const state = pending
    ? "pending"
    : isStale
      ? "stale"
      : forbidden
        ? "forbidden"
        : invalidRequest
          ? "invalid"
          : "ready";

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!proposal || !canConfirm) return;
    if (!proposalKey || inFlightKeysRef.current.has(proposalKey)) return;
    if (declassificationRequired && !declassificationConfirmed) return;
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
      expected_revision: proposal.expected_revision,
      confirmation_digest: proposal.confirmation_digest,
      audience_diff_digest: proposal.audience_diff_digest,
      mode: proposal.mode,
      human_confirmed: true,
      auto_apply: false,
      modify_manual_annotations: false,
      declassification_confirmed: declassificationRequired ? declassificationConfirmed : false,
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
      setHumanConfirmed(false);
      setDeclassificationConfirmed(false);
      setSuccess(true);
      onNotify?.(t("adoption.confirmedStatus"));
      onConfirmed?.(result, request);
    } catch (err) {
      if (!requestIsActive()) return;
      setHumanConfirmed(false);
      setDeclassificationConfirmed(false);
      setSuccess(false);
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
            : code === "human_confirmation_required"
              ? t("adoption.confirmDeclassificationRequired")
              : t("adoption.confirmStale"),
        );
      } else if (status === 400 || code === "invalid_adoption_request") {
        setInvalidRequest(true);
        setErrorMessage(t("adoption.confirmInvalid"));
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
      data-adoption-confirmed={String(humanConfirmed)}
      data-adoption-declassification-required={String(declassificationRequired)}
      data-adoption-declassification-confirmed={String(declassificationConfirmed)}
      data-adoption-invalid={String(invalidRequest)}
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
        data-adoption-permissions="audience-diff"
      >
        <h5>{t("adoption.audienceHeading")}</h5>
        <p>{t("adoption.audienceBody")}</p>
        <dl className="adoption-audience-grid">
          <div>
            <dt>{t("adoption.sourceCommonReaders")}</dt>
            <dd data-audience-count="source_common_readers">
              {proposal.audience_diff.source_common_readers}
            </dd>
          </div>
          <div>
            <dt>{t("adoption.targetReaders")}</dt>
            <dd data-audience-count="target_readers">{proposal.audience_diff.target_readers}</dd>
          </div>
          <div>
            <dt>{t("adoption.addedReaders")}</dt>
            <dd data-audience-count="added_readers">{proposal.audience_diff.added_readers}</dd>
          </div>
          <div>
            <dt>{t("adoption.addedEditors")}</dt>
            <dd data-audience-count="added_editors">{proposal.audience_diff.added_editors}</dd>
          </div>
        </dl>
        <p
          className={
            proposal.audience_diff.public_read
              ? "adoption-muted adoption-public-read is-public"
              : "adoption-muted adoption-public-read"
          }
          data-adoption-public-read={String(proposal.audience_diff.public_read)}
        >
          {proposal.audience_diff.public_read
            ? t("adoption.publicReadYes")
            : t("adoption.publicReadNo")}
        </p>
        <b>{t("adoption.addedLinkScopes")}</b>
        {proposal.audience_diff.added_link_scopes.length > 0 ? (
          <ul className="adoption-scope-list" data-adoption-scope-list="true">
            {proposal.audience_diff.added_link_scopes.map((scope, index) => (
              <li key={`${scope.kind}-${index}`} data-adoption-scope-kind={scope.kind}>
                <b>
                  {scope.kind === "share_link"
                    ? t("adoption.scopeShareLink")
                    : t("adoption.scopeMcpDelegation")}
                </b>
                <span>
                  {scope.kind === "share_link"
                    ? scope.scope_type === "note"
                      ? t("adoption.scopeNote")
                      : t("adoption.scopeWorkspace")
                    : scope.scope_type === "notes"
                      ? t("adoption.scopeNotes")
                      : t("adoption.scopeWorkspace")}
                  {" · "}
                  {scope.role === "editor" ? t("adoption.roleEditor") : t("adoption.roleViewer")}
                  {scope.kind === "share_link"
                    ? ` · ${
                        scope.access_mode === "public_read"
                          ? t("adoption.accessModePublicRead")
                          : t("adoption.accessModeInvite")
                      }`
                    : ` · ${scope.scopes
                        .map((item) =>
                          item === "read"
                            ? t("adoption.mcpScopeRead")
                            : item === "search"
                              ? t("adoption.mcpScopeSearch")
                              : t("adoption.mcpScopeLinks"),
                        )
                        .join(", ")}`}
                </span>
                <span data-adoption-scope-expiry="true">
                  {scope.expires === null
                    ? t("adoption.scopeNoExpiry")
                    : t("adoption.scopeExpires", {
                        date: formatExpiry(scope.expires, i18n.language),
                      })}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="adoption-muted" data-adoption-scope-list="empty">
            {t("adoption.noAddedLinkScopes")}
          </p>
        )}
      </section>

      {declassificationRequired ? (
        <div
          className="adoption-banner is-declassification"
          role="note"
          data-adoption-declassification-warning="true"
        >
          <b>{t("adoption.declassificationHeading")}</b>
          <p>{t("adoption.declassificationWarning")}</p>
        </div>
      ) : (
        <p className="adoption-muted" data-adoption-declassification-warning="false">
          {t("adoption.declassificationNotRequired")}
        </p>
      )}

      {isStale && (
        <div className="adoption-banner is-stale" role="alert" data-adoption-stale-banner="true">
          <b>{t("adoption.staleBanner")}</b>
          {revisionMismatch && typeof currentRevision === "number" && (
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
        <b>{targetLabel}</b>
        <small>
          {t("adoption.targetMeta", {
            title: targetLabel,
            rev: expectedRevision,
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
          <code>{confirmationDigest}</code>
        </p>
        <p
          className="adoption-digest"
          data-adoption-audience-digest={proposal.audience_diff_digest}
        >
          <span>{t("adoption.audienceDigestLabel")}</span>
          <code>{proposal.audience_diff_digest}</code>
        </p>
        <label className="adoption-check">
          <input
            type="checkbox"
            data-adoption-checkbox="human"
            checked={humanConfirmed}
            disabled={pending || disabled || isStale}
            onChange={(event) => {
              setHumanConfirmed(event.target.checked);
              setSuccess(false);
              setErrorMessage("");
            }}
          />
          <span>{t("adoption.confirmCheckbox")}</span>
        </label>
        {declassificationRequired && (
          <label className="adoption-check adoption-check-declassification">
            <input
              type="checkbox"
              data-adoption-checkbox="declassification"
              checked={declassificationConfirmed}
              disabled={pending || disabled || isStale}
              onChange={(event) => {
                setDeclassificationConfirmed(event.target.checked);
                setSuccess(false);
                setErrorMessage("");
              }}
            />
            <span>{t("adoption.declassificationCheckbox")}</span>
          </label>
        )}
        <p className="adoption-muted">{t("adoption.confirmNote")}</p>
        {errorMessage && (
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
