import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  KnowledgeAdoptionPreview,
  type KnowledgeAdoptionPreviewProps,
} from "./knowledge-adoption-preview";

/** Native disclosure keeps pointer and keyboard behavior identical on mobile. */
export function KnowledgeSection({
  title,
  count,
  children,
  initiallyOpen = true,
  adoptionPreview = null,
}: {
  title: string;
  count?: number;
  children: React.ReactNode;
  initiallyOpen?: boolean;
  adoptionPreview?: KnowledgeAdoptionPreviewProps | null;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <details
      className="knowledge-section"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>
        {title}
        {count !== undefined && <span className="n">{count}</span>}
      </summary>
      <div className="knowledge-content">
        {children}
        {adoptionPreview && <KnowledgeAdoptionPreview {...adoptionPreview} />}
      </div>
    </details>
  );
}

/** Mounted only when preview data or a disabled/404 state exists; never fetches on mount. */
export function KnowledgeAdoptionSection({
  initiallyOpen = true,
  ...preview
}: KnowledgeAdoptionPreviewProps & { initiallyOpen?: boolean }) {
  const { t } = useTranslation();
  if (!preview.preview && !preview.unavailable) return null;
  return (
    <KnowledgeSection title={t("adoption.sectionTitle")} initiallyOpen={initiallyOpen}>
      <KnowledgeAdoptionPreview {...preview} />
    </KnowledgeSection>
  );
}
