import type {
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
  /** Awareness (#46) is unconditionally blocked; any truthy runtime value is rejected. */
  readonly awarenessEnabled?: false;
}

/** Explicit default-OFF guard for C2 offline outbox and multi-tab leases.
 * Awareness (#46) remains strictly excluded and viewers cannot publish writes or presence.
 */
export function createCollaborationFeatureGuard(
  input: CollaborationFeatureFlagInput = {},
): CollaborationFeatureGuard {
  const rawAwareness = (input as { awarenessEnabled?: unknown }).awarenessEnabled;
  if (rawAwareness !== undefined && rawAwareness !== false) {
    throw new Error("Awareness (#46) is excluded and cannot be enabled");
  }

  const flags: Readonly<CollaborationFeatureFlags> = Object.freeze({
    offlineOutboxEnabled: input.offlineOutboxEnabled === true,
    multiTabLeaseEnabled: input.multiTabLeaseEnabled === true,
    awarenessEnabled: false,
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

  const canPublishAwareness = (
    context: Pick<FeatureAccessContext, "role">,
  ): FeatureGuardDecision => ({
    allowed: false,
    code: "awareness_blocked",
    reason:
      context.role === "viewer"
        ? "Viewers cannot publish presence; awareness (#46) is strictly excluded"
        : "Awareness (#46) is disabled and strictly excluded",
  });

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
      const decision = canPublishAwareness(context);
      const code = decision.allowed ? "awareness_blocked" : decision.code;
      const reason = decision.allowed ? "Awareness (#46) is excluded" : decision.reason;
      throw new Error(`Collaboration awareness blocked (${code}): ${reason}`);
    },
  };
}
