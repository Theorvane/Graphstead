import type {
  AwarenessPublishContext,
  CollaborationFeatureFlags,
  CollaborationFeatureGuard,
  FeatureAccessContext,
  FeatureGuardDecision,
} from "../contracts/collaboration-outbox";

export const DEFAULT_COLLABORATION_FLAGS: Readonly<CollaborationFeatureFlags> = Object.freeze({
  offlineOutboxEnabled: false,
  multiTabLeaseEnabled: false,
  awarenessEnabled: false,
});

export interface CollaborationFeatureFlagInput {
  readonly offlineOutboxEnabled?: boolean;
  readonly multiTabLeaseEnabled?: boolean;
  /** Explicit opt-in for ephemeral awareness (#46). Non-boolean values fail closed. */
  readonly awarenessEnabled?: boolean;
}

/** Explicit default-OFF guard for C2 offline outbox, multi-tab leases and ephemeral
 * awareness. Viewers cannot publish writes or presence; presence never enters the
 * durable outbox even when the awareness flag is enabled.
 */
export function createCollaborationFeatureGuard(
  input: CollaborationFeatureFlagInput = {},
): CollaborationFeatureGuard {
  const flags: Readonly<CollaborationFeatureFlags> = Object.freeze({
    offlineOutboxEnabled: input.offlineOutboxEnabled === true,
    multiTabLeaseEnabled: input.multiTabLeaseEnabled === true,
    awarenessEnabled: input.awarenessEnabled === true,
  });

  const canUseOfflineOutbox = (context: FeatureAccessContext): FeatureGuardDecision => {
    if (!flags.offlineOutboxEnabled) {
      return {
        allowed: false,
        code: "feature_disabled",
        reason: "Offline outbox is disabled by default",
      };
    }
    if (!context.consented) {
      return {
        allowed: false,
        code: "consent_required",
        reason: "Explicit offline persistence consent is required",
      };
    }
    if (context.role === "viewer") {
      return {
        allowed: false,
        code: "read_only_viewer",
        reason: "Viewers cannot queue or publish writes",
      };
    }
    if (!context.writable) {
      return {
        allowed: false,
        code: "write_forbidden",
        reason: "Current document capability is not writable",
      };
    }
    return { allowed: true };
  };

  const canEnqueueWrite = (context: FeatureAccessContext): FeatureGuardDecision =>
    canUseOfflineOutbox(context);

  const canPublishAwareness = (context: AwarenessPublishContext): FeatureGuardDecision => {
    if (!flags.awarenessEnabled) {
      return {
        allowed: false,
        code: "awareness_blocked",
        reason: "Awareness (#46) is disabled",
      };
    }
    if (context.role === "viewer") {
      return {
        allowed: false,
        code: "awareness_blocked",
        reason: "Viewers cannot publish presence",
      };
    }
    if (context.writable === false) {
      return {
        allowed: false,
        code: "write_forbidden",
        reason: "Current document capability is not writable",
      };
    }
    return { allowed: true };
  };

  const canUseMultiTabLease = (): FeatureGuardDecision => {
    if (!flags.multiTabLeaseEnabled) {
      return {
        allowed: false,
        code: "feature_disabled",
        reason: "Multi-tab flush lease coordination is disabled by default",
      };
    }
    return { allowed: true };
  };

  return {
    flags,
    canUseOfflineOutbox,
    canEnqueueWrite,
    canPublishAwareness,
    canUseMultiTabLease,
    assertWriteAllowed(context: FeatureAccessContext): void {
      const decision = canEnqueueWrite(context);
      if (!decision.allowed) {
        throw new Error(`Collaboration write blocked (${decision.code}): ${decision.reason}`);
      }
    },
    assertAwarenessBlocked(
      context: Pick<FeatureAccessContext, "role"> = { role: "viewer" },
    ): never {
      // Presence is ephemeral and must never enter the durable outbox, even when
      // awareness publishing is independently enabled for the live socket.
      const reason =
        context.role === "viewer"
          ? "Viewers cannot publish presence; presence never enters the durable outbox"
          : "Presence is ephemeral and never enters the durable outbox";
      throw new Error(`Collaboration awareness blocked (awareness_blocked): ${reason}`);
    },
  };
}
