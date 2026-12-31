import React from "react";

// Stored values share the existing 16-character icon field with user emoji.
export const iconNames = [
  "note",
  "folder",
  "book",
  "source",
  "pen",
  "pin",
  "calendar",
  "clock",
  "check",
  "list",
  "table",
  "board",
  "star",
  "spark",
  "bolt",
  "sun",
  "moon",
  "focus",
  "image",
  "grid",
  "code",
  "hash",
  "link",
  "links",
  "account",
  "globe",
  "device",
  "gear",
  "lock",
  "plugin",
] as const;

const names = new Set<string>(iconNames);
const oldDefaults = new Map([
  ["✅", "check"],
  ["📚", "book"],
  ["🗃️", "table"],
  ["🧠", "sense"],
  ["🔐", "lock"],
  ["✨", "spark"],
  ["🕸️", "links"],
]);

export function collectionIcon(value: string) {
  const name = oldDefaults.get(value);
  return name ? "i:" + name : value;
}

export function ContentIcon({ value, fallback = "note" }: { value?: string; fallback?: string }) {
  if (value && !value.startsWith("i:")) {
    return <span aria-hidden="true">{value.startsWith("e:") ? value.slice(2) : value}</span>;
  }
  const name = value?.slice(2) || fallback;
  const safeName = names.has(name) || name === "sense" || name === "word" ? name : "note";
  return (
    <span
      className="content-icon"
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: window.icon(safeName) }}
    />
  );
}
