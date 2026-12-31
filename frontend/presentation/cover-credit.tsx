import React, { useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useTranslation } from "react-i18next";
import type { CoverCredit } from "../contracts/covers";
import { creditPlainText, creditRequiresPersistentByline, safeCreditLinks } from "../domain/cover";
import { Icon } from "./icon";

function CreditLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a className="cover-credit-link" href={href} target="_blank" rel="noopener noreferrer">
      {children}
      <span aria-hidden="true"> ↗</span>
    </a>
  );
}

/** Attribution trigger and plain-text credit dialog shared by every cover surface. */
export function CoverCredit({
  credit,
  variant = "overlay",
  className = "",
}: {
  credit?: CoverCredit | null;
  variant?: "overlay" | "compact" | "inline";
  className?: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  if (!credit || typeof credit !== "object") return null;
  const title = creditPlainText(credit.title);
  const creator = creditPlainText(credit.creator);
  const attribution = creditPlainText(credit.attribution_text);
  const licenseName = creditPlainText(credit.license?.name);
  const licenseVersion = creditPlainText(credit.license?.version);
  if (!creator && !title && !attribution && !licenseName) return null;
  const links = safeCreditLinks(credit);
  const persistent = creditRequiresPersistentByline(credit);
  const byline = attribution || creator;
  const triggerLabel =
    variant === "compact"
      ? null
      : persistent
        ? byline || t("covers.creditShort")
        : t("covers.creditShort");
  const providerLabel = t(`covers.providers.${credit.provider}` as never);
  const classes = [
    "cover-credit",
    `cover-credit-${variant}`,
    persistent ? "is-persistent" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <>
      <button
        type="button"
        className={classes}
        aria-label={t("covers.creditsTitle")}
        aria-haspopup="dialog"
        onClick={(event) => {
          event.stopPropagation();
          setOpen(true);
        }}
      >
        {variant === "compact" ? (
          <span aria-hidden="true" className="cover-credit-mark">
            ©
          </span>
        ) : (
          <>
            <Icon name="image" />
            <span className="cover-credit-label">{triggerLabel}</span>
          </>
        )}
      </button>
      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="radix-overlay" />
          <Dialog.Content
            className="radix-content dlg cover-credit-dlg"
            aria-describedby={undefined}
          >
            <header className="cover-credit-head">
              <Dialog.Title className="cover-credit-heading">
                {t("covers.creditsTitle")}
              </Dialog.Title>
              <Dialog.Close asChild>
                <button type="button" className="btn icon" aria-label={t("common.close")}>
                  <Icon name="x" />
                </button>
              </Dialog.Close>
            </header>
            <div className="cover-credit-body">
              {title && <p className="cover-credit-title">{title}</p>}
              <dl className="cover-credit-list">
                <div>
                  <dt>{t("covers.creditCreator")}</dt>
                  <dd>
                    {links.creator ? (
                      <CreditLink href={links.creator}>{creator || title}</CreditLink>
                    ) : (
                      creator
                    )}
                  </dd>
                </div>
                {links.source && (
                  <div>
                    <dt>{t("covers.creditSource")}</dt>
                    <dd>
                      <CreditLink href={links.source}>{t("covers.creditSourceOpen")}</CreditLink>
                    </dd>
                  </div>
                )}
                {licenseName && (
                  <div>
                    <dt>{t("covers.creditLicense")}</dt>
                    <dd>
                      {links.license ? (
                        <CreditLink href={links.license}>
                          {licenseName}
                          {licenseVersion ? ` ${licenseVersion}` : ""}
                        </CreditLink>
                      ) : (
                        <>
                          {licenseName}
                          {licenseVersion ? ` ${licenseVersion}` : ""}
                        </>
                      )}
                    </dd>
                  </div>
                )}
                <div>
                  <dt>{t("covers.creditProvider")}</dt>
                  <dd>{providerLabel}</dd>
                </div>
              </dl>
              {attribution && attribution !== creator && (
                <p className="cover-credit-attribution">{attribution}</p>
              )}
              <p className="cover-credit-note">{t("covers.creditExternalNote")}</p>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
