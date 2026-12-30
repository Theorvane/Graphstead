import React from "react";
import {
  type AwarenessColor,
  type AwarenessConnectionStatus,
  type AwarenessParticipant,
  isAwarenessColor,
  validateAwarenessDisplayName,
} from "../contracts/awareness";

export interface AwarenessOverlayStrings {
  readonly regionLabel: string;
  readonly unnamedParticipant: string;
  readonly status: Readonly<Record<AwarenessConnectionStatus, string>>;
}

export const DEFAULT_AWARENESS_OVERLAY_STRINGS: AwarenessOverlayStrings = {
  regionLabel: "Live editors",
  unnamedParticipant: "Editor",
  status: {
    disabled: "Presence off",
    connecting: "Connecting presence",
    live: "Presence live",
    disconnected: "Presence disconnected",
  },
};

export type AwarenessOverlayStringsInput = {
  readonly regionLabel?: string;
  readonly unnamedParticipant?: string;
  readonly status?: Partial<Record<AwarenessConnectionStatus, string>>;
};

export interface AwarenessCaretPosition {
  readonly left: number;
  readonly top: number;
  readonly height: number;
}

export interface AwarenessOverlayProps {
  readonly status: AwarenessConnectionStatus;
  readonly participants: readonly AwarenessParticipant[];
  /** Caller-provided localized strings; no locale file edits required to mount. */
  readonly labels?: AwarenessOverlayStringsInput;
  /** Optional caller-resolved caret geometry; unmapped carets are simply omitted. */
  readonly resolvePosition?: (participant: AwarenessParticipant) => AwarenessCaretPosition | null;
  readonly className?: string;
}

const COLOR_VALUES: Readonly<Record<AwarenessColor, string>> = {
  coral: "#d95f5f",
  amber: "#c98a1b",
  teal: "#1f9d8b",
  cobalt: "#3b6fd8",
  plum: "#8b4bb8",
  olive: "#7b8b2a",
  crimson: "#b8325a",
  slate: "#64748b",
};
const MAX_VISIBLE_LABELS = 2;

function resolveStrings(input?: AwarenessOverlayStringsInput): AwarenessOverlayStrings {
  return {
    regionLabel: input?.regionLabel ?? DEFAULT_AWARENESS_OVERLAY_STRINGS.regionLabel,
    unnamedParticipant:
      input?.unnamedParticipant ?? DEFAULT_AWARENESS_OVERLAY_STRINGS.unnamedParticipant,
    status: {
      ...DEFAULT_AWARENESS_OVERLAY_STRINGS.status,
      ...(input?.status ?? {}),
    },
  };
}

function finitePosition(
  position: AwarenessCaretPosition | null | undefined,
): AwarenessCaretPosition | null {
  if (!position) return null;
  if (
    !Number.isFinite(position.left) ||
    !Number.isFinite(position.top) ||
    !Number.isFinite(position.height)
  )
    return null;
  return position;
}

/** Pointer-transparent presence labels and carets rendered outside editable DOM.
 * Only caller-chosen validated display names are shown; account identifiers are never read.
 */
export function AwarenessOverlay({
  status,
  participants,
  labels,
  resolvePosition,
  className,
}: AwarenessOverlayProps) {
  const strings = resolveStrings(labels);
  const rows = participants.map((participant) => ({
    participant,
    label: validateAwarenessDisplayName(participant.display_name) ?? strings.unnamedParticipant,
    color: isAwarenessColor(participant.color) ? participant.color : "slate",
  }));
  const statusText = strings.status[status] ?? strings.status.disabled;
  const visibleRows = rows.slice(0, MAX_VISIBLE_LABELS);
  const hiddenCount = rows.length - visibleRows.length;
  return (
    <div
      className={className ? `awareness-overlay ${className}` : "awareness-overlay"}
      data-awareness-overlay="true"
      data-awareness-status={status}
      role="status"
      aria-live="polite"
      aria-label={`${strings.regionLabel}: ${statusText}`}
      style={{
        position: "absolute",
        inset: 0,
        overflow: "hidden",
        pointerEvents: "none",
      }}
    >
      <div
        className="awareness-presence-labels"
        aria-hidden="true"
        style={{
          position: "absolute",
          top: 0,
          right: 0,
          display: "flex",
          flexWrap: "nowrap",
          alignItems: "center",
          justifyContent: "flex-end",
          maxWidth: "100%",
          minWidth: 0,
          gap: "0.25rem",
          pointerEvents: "none",
        }}
      >
        {visibleRows.map(({ participant, label, color }) => (
          <span
            key={participant.handle}
            className="awareness-presence-label"
            data-awareness-handle={participant.handle}
            data-awareness-color={color}
            style={{
              color: COLOR_VALUES[color],
              fontSize: "0.75rem",
              lineHeight: 1.4,
              pointerEvents: "none",
              userSelect: "none",
            }}
          >
            {label}
            {participant.selection ? (
              <span
                className="awareness-selection-indicator"
                data-awareness-selection="true"
                aria-hidden="true"
                style={{ pointerEvents: "none" }}
              />
            ) : null}
          </span>
        ))}
        {hiddenCount > 0 ? (
          <span
            className="awareness-presence-overflow"
            data-awareness-overflow={hiddenCount}
            style={{
              fontSize: "0.75rem",
              lineHeight: 1.4,
              pointerEvents: "none",
              userSelect: "none",
            }}
          >
            +{hiddenCount}
          </span>
        ) : null}
      </div>
      {resolvePosition
        ? rows.map(({ participant, label, color }) => {
            const position = finitePosition(resolvePosition(participant));
            if (!position) return null;
            return (
              <React.Fragment key={`caret-${participant.handle}`}>
                <span
                  className="awareness-caret"
                  data-awareness-handle={participant.handle}
                  data-awareness-color={color}
                  aria-hidden="true"
                  style={{
                    position: "absolute",
                    left: position.left,
                    top: position.top,
                    width: 2,
                    height: position.height,
                    backgroundColor: COLOR_VALUES[color],
                    pointerEvents: "none",
                  }}
                />
                <span
                  className="awareness-caret-label"
                  data-awareness-handle={participant.handle}
                  data-awareness-color={color}
                  aria-hidden="true"
                  style={{
                    position: "absolute",
                    left: position.left,
                    top: Math.max(0, position.top - 18),
                    color: COLOR_VALUES[color],
                    fontSize: "0.75rem",
                    lineHeight: "18px",
                    whiteSpace: "nowrap",
                    pointerEvents: "none",
                    userSelect: "none",
                  }}
                >
                  {label}
                </span>
              </React.Fragment>
            );
          })
        : null}
    </div>
  );
}
