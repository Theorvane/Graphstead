import React, { useState } from "react";

/** Native disclosure keeps pointer and keyboard behavior identical on mobile. */
export function KnowledgeSection({
  title,
  count,
  children,
  initiallyOpen = true,
}: {
  title: string;
  count?: number;
  children: React.ReactNode;
  initiallyOpen?: boolean;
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
      <div className="knowledge-content">{children}</div>
    </details>
  );
}
