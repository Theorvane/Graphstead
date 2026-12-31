import React, { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Collection, CollectionsPort } from "../../contracts/collections";
import type { PropertiesPort, PropertyDefinition } from "../../contracts/properties";
import { displayForType, displayTextForValue, ownValue } from "../../domain/property-values";
import { Icon } from "../icon";
import { CollectionMemberships } from "./collection-memberships";
import { PropertyField } from "./property-field";
import { NotePropertyConflict } from "./property-conflict";
import { PropertyPickerDialog } from "./property-picker";
import { useNoteProperties } from "./use-note-properties";

/** Boxless document metadata: membership shortcuts, quiet 120px/1fr property rows. */
export function NotePropertiesStrip({
  propertiesClient,
  collectionsClient,
  noteId,
  workspaceId,
  clearEpoch,
  canEdit,
  canEditWorkspace,
  collections,
  collectionsHasMore,
  onLoadMoreCollections,
  refreshKey,
  onOpenCollection,
  onNotify,
  onRefreshCollections,
}: {
  propertiesClient: PropertiesPort;
  collectionsClient: CollectionsPort;
  noteId: string;
  workspaceId: string;
  clearEpoch: number;
  canEdit: boolean;
  canEditWorkspace: boolean;
  collections: Collection[];
  collectionsHasMore?: boolean;
  onLoadMoreCollections?: () => void;
  refreshKey?: string | number;
  onOpenCollection: (collectionId: string) => void;
  onNotify: (message: string) => void;
  onRefreshCollections?: () => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const props = useNoteProperties({
    propertiesClient,
    collectionsClient,
    noteId,
    workspaceId,
    clearEpoch,
    refreshKey,
    canEdit,
    canEditWorkspace,
    onNotify,
    onRefreshCollections,
  });
  const [addOpen, setAddOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);

  const populatedIds = useMemo(() => {
    const set = new Set<string>();
    if (!props.data) return set;
    for (const key of Object.keys(props.data.properties)) {
      if (
        ownValue(props.data.properties, key) !== undefined &&
        ownValue(props.data.properties, key) !== null
      ) {
        set.add(key);
      }
    }
    return set;
  }, [props.data]);

  const shownDefs = useMemo(() => {
    if (showAll || props.visiblePropDefs.length <= 3) return props.visiblePropDefs;
    const extra = new Set(props.drafts.keys());
    const priority = props.visiblePropDefs.filter(
      (def) => populatedIds.has(def.id) || extra.has(def.id),
    );
    const rest = props.visiblePropDefs.filter(
      (def) => !populatedIds.has(def.id) && !extra.has(def.id),
    );
    const picked = [...priority, ...rest].slice(0, 3);
    const pickedIds = new Set(picked.map((d) => d.id));
    return props.visiblePropDefs.filter((def) => pickedIds.has(def.id));
  }, [props.visiblePropDefs, props.drafts, populatedIds, showAll]);

  if (!props.data && !props.loadError) return null;

  const memberships = props.data?.collections ?? [];
  const hasMore = props.visiblePropDefs.length > shownDefs.length;
  const collapseLabel = props.collapsed
    ? t("noteProperties.toggleExpand")
    : t("noteProperties.toggleCollapse");
  const canAdd = canEdit && canEditWorkspace;

  return (
    <>
      <section className="nprops-strip" aria-label={t("noteProperties.sectionLabel")}>
        <div className="nprops-membership-row">
          <button
            type="button"
            className="nprops-disclosure"
            aria-expanded={!props.collapsed}
            aria-label={collapseLabel}
            title={collapseLabel}
            onClick={() => props.setCollapsed((prev) => !prev)}
          >
            <span aria-hidden="true">{props.collapsed ? "›" : "⌄"}</span>
          </button>
          <CollectionMemberships
            memberships={memberships}
            collections={collections}
            collectionsHasMore={collectionsHasMore}
            onLoadMoreCollections={onLoadMoreCollections}
            canEditWorkspace={canEditWorkspace}
            linkBusyId={props.linkBusyId}
            maxVisible={props.collapsed ? 2 : undefined}
            onOpenCollection={(id) => void props.openCollection(id, onOpenCollection)}
            onLinkCollection={(collection) => {
              void props.linkCollection(collection);
            }}
          />
          {props.collapsed && props.visiblePropDefs.length > 0 && (
            <button
              type="button"
              className="nprops-collapsed-props"
              onClick={() => props.setCollapsed(false)}
            >
              {t("noteProperties.propertiesCount", { count: props.visiblePropDefs.length })}
            </button>
          )}
        </div>

        {!props.collapsed && (
          <div className="nprops-body">
            {props.loadError && (
              <div className="nprops-load-error col-inline-error" role="alert">
                <span>{props.loadError}</span>
                <button type="button" className="btn line" onClick={() => void props.reload()}>
                  {t("common.retry")}
                </button>
              </div>
            )}
            {!props.data && !props.loadError && props.loading && (
              <div className="nprops-loading" role="status" aria-live="polite">
                {t("noteProperties.loading")}
              </div>
            )}
            {props.data && (
              <>
                {props.conflict && (
                  <NotePropertyConflict
                    definition={props.definitionMap.get(props.conflict.propId)}
                    serverValue={props.conflict.serverValue}
                    localValue={props.conflict.localValue}
                    canEdit={canEdit}
                    busy={props.savingProps.has(props.conflict.propId)}
                    onUseServer={props.discardConflict}
                    onApplyMine={() => void props.applyMine()}
                  />
                )}
                {props.saveError && !props.conflict && (
                  <div className="nprops-error-row" role="alert" aria-live="assertive">
                    <span>{props.saveError}</span>
                  </div>
                )}
                {props.visiblePropDefs.length > 0 && (
                  <div className="nprops-grid">
                    {shownDefs.map((def: PropertyDefinition) => {
                      const draft = props.drafts.get(def.id);
                      const baseRaw = ownValue(props.data?.properties, def.id);
                      const rawValue = draft ? draft.value : displayForType(def, baseRaw);
                      const errorText = props.rowErrors.get(def.id);
                      const blocked = props.conflict !== null;
                      return (
                        <div key={def.id} className="nprops-row" data-prop-id={def.id}>
                          <div className="nprops-label" title={def.id}>
                            <span>{def.name}</span>
                          </div>
                          <div className="nprops-value">
                            <PropertyField
                              def={def}
                              value={rawValue}
                              canEdit={canEdit}
                              blocked={blocked}
                              saving={props.savingProps.has(def.id)}
                              invalid={Boolean(errorText)}
                              onChange={(value) => props.setDraftValue(def.id, value)}
                              onCommit={() => void props.commitDraft(def.id)}
                              onChangeCommit={(value) => props.changeAndCommit(def.id, value)}
                              onRevert={() => props.revertDraft(def.id)}
                              onError={(message) => props.setRowError(def.id, message)}
                            />
                            {errorText && (
                              <div
                                className="nprops-row-error"
                                id={`nprops-err-${def.id}`}
                                role="alert"
                                aria-live="assertive"
                              >
                                {errorText}
                                <button
                                  type="button"
                                  className="nprops-retry"
                                  disabled={blocked || props.savingProps.has(def.id)}
                                  onClick={() => void props.retrySave(def.id)}
                                >
                                  {t("common.retry")}
                                </button>
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
                {hasMore && (
                  <button
                    type="button"
                    className="btn ghost nprops-more-btn"
                    onClick={() => setShowAll(true)}
                  >
                    {t("noteProperties.moreProperties")}
                  </button>
                )}
                {props.data.collections.length === 0 &&
                  props.visiblePropDefs.length === 0 &&
                  !canEdit && <div className="nprops-empty">—</div>}
                {canEdit && (
                  <button
                    type="button"
                    className="btn ghost nprops-add-btn"
                    onClick={() => setAddOpen(true)}
                  >
                    {t("noteProperties.addPropertyAction")}
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </section>
      {props.data && (
        <PropertyPickerDialog
          open={addOpen}
          onOpenChange={setAddOpen}
          definitions={props.definitions}
          unusedDefinitions={props.unusedDefinitions}
          propertiesClient={propertiesClient}
          onReuse={props.reuseDefinition}
          onCreated={(def) => void props.definitionCreated(def)}
          onNotify={onNotify}
        />
      )}
    </>
  );
}

export { displayTextForValue, Icon };
