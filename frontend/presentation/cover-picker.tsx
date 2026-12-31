import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as Tabs from "@radix-ui/react-tabs";
import { useTranslation } from "react-i18next";
import type {
  CoverCategory,
  CoverCategoryFilter,
  CoverGalleryItem,
  CoverGalleryResponse,
  CoverProvider,
  CoverProviderId,
  CoverSearchRequest,
  CoverTarget,
  CoversPort,
} from "../contracts/covers";
import { COVER_CATEGORIES, COVER_PROVIDER_IDS } from "../contracts/covers";
import {
  COVER_PRESETS,
  type CoverPresetId,
  coverErrorMessage,
  isCoverHandle,
  isPresetCover,
  isValidCoverCategoryFilter,
} from "../domain/cover";
import {
  coverTargetKey,
  coverRequestGuard,
  freshCoverRequestId,
} from "../application/cover-requests";
import { isComposing } from "./events";
import { Icon } from "./icon";
import { CoverCredit } from "./cover-credit";
import { SelectOptionMenu } from "./properties/select-option-menu";

export interface CoverApplyResult {
  ok: boolean;
  message?: string;
}

const PRESET_LABEL_KEYS: Record<CoverPresetId, string> = {
  "gradient-slate": "covers.presetNames.gradientSlate",
  "gradient-dawn": "covers.presetNames.gradientDawn",
  "gradient-ocean": "covers.presetNames.gradientOcean",
  "gradient-forest": "covers.presetNames.gradientForest",
  "gradient-lavender": "covers.presetNames.gradientLavender",
  "gradient-mist": "covers.presetNames.gradientMist",
  "gradient-aurora": "covers.presetNames.gradientAurora",
  "solid-sand": "covers.presetNames.solidSand",
  "solid-blue": "covers.presetNames.solidBlue",
  "solid-moss": "covers.presetNames.solidMoss",
  "solid-plum": "covers.presetNames.solidPlum",
};

function providerLabel(translate: (key: string) => string, id: CoverProviderId): string {
  return translate(`covers.providers.${id}`);
}

function categoryLabel(translate: (key: string) => string, id: CoverCategoryFilter): string {
  return translate(`covers.categories.${id}`);
}

function CandidateThumb({ item }: { item: CoverGalleryItem }) {
  const [failed, setFailed] = useState(false);
  const [failedSource, setFailedSource] = useState(item.preview_path);
  useEffect(() => {
    if (failedSource !== item.preview_path) {
      setFailedSource(item.preview_path);
      setFailed(false);
    }
  }, [item.preview_path, failedSource]);
  return (
    <span className={`cover-candidate-thumb${failed ? " has-error" : ""}`}>
      {failed ? (
        <span className="cover-visual-fallback" aria-hidden="true" />
      ) : (
        <img
          src={item.preview_path}
          alt=""
          loading="lazy"
          decoding="async"
          width={item.width}
          height={item.height}
          draggable={false}
          onError={() => setFailed(true)}
        />
      )}
    </span>
  );
}

/** Shared gallery/preset cover picker used by pages, gallery cards and Peek. */
export function CoverPicker({
  open,
  onOpenChange,
  target,
  lang,
  currentCover,
  coversClient,
  onApply,
  onRemove,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: CoverTarget | null;
  lang: "ko" | "en";
  currentCover: string;
  coversClient: CoversPort | null;
  onApply: (cover: string, source: "preset" | "photo") => Promise<CoverApplyResult>;
  onRemove: () => Promise<CoverApplyResult>;
}) {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const [tab, setTab] = useState("gallery");
  const [providers, setProviders] = useState<CoverProvider[]>([]);
  const [categories, setCategories] = useState<CoverCategory[]>([]);
  const [items, setItems] = useState<CoverGalleryItem[]>([]);
  const [category, setCategory] = useState<CoverCategoryFilter>("all");
  const [provider, setProvider] = useState<CoverProviderId>("curated");
  const [searchInput, setSearchInput] = useState("");
  const [localQuery, setLocalQuery] = useState("");
  const [searchState, setSearchState] = useState<{
    q: string;
    provider: CoverProviderId;
    category: CoverCategoryFilter;
  } | null>(null);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"select" | "apply" | "remove" | null>(null);
  const [selectingId, setSelectingId] = useState<string | null>(null);
  const [composing, setComposing] = useState(false);
  const composingRef = useRef(false);
  const guardRef = useRef<ReturnType<typeof coverRequestGuard> | null>(null);
  if (!guardRef.current) guardRef.current = coverRequestGuard();
  const openRef = useRef(open);
  openRef.current = open;
  const opSeqRef = useRef(0);
  const targetKey = target ? coverTargetKey(target) : "";
  const noteId = target?.kind === "note" ? target.id : undefined;

  const tr = useCallback((key: string) => String(tRef.current(key as never)), []);

  const loadGallery = useCallback(
    (nextCategory: CoverCategoryFilter, nextPage: number, append: boolean) => {
      if (!coversClient || !target) {
        setError(tr("covers.offlineNotice"));
        setLoading(false);
        setLoadingMore(false);
        return;
      }
      const guard = guardRef.current!;
      const { signal, isCurrent } = guard.start();
      setError(null);
      if (append) setLoadingMore(true);
      else setLoading(true);
      coversClient
        .gallery({
          category: nextCategory,
          page: nextPage,
          lang,
          noteId,
          signal,
        })
        .then((res: CoverGalleryResponse) => {
          if (!isCurrent()) return;
          const nextProviders = Array.isArray(res.providers) ? res.providers : [];
          const nextCategories = (Array.isArray(res.categories) ? res.categories : []).filter(
            (value): value is CoverCategory =>
              value === "nature" ||
              value === "architecture" ||
              value === "minimal" ||
              value === "abstract" ||
              value === "space",
          );
          setProviders(nextProviders);
          setCategories(nextCategories);
          const nextItems = Array.isArray(res.items) ? res.items : [];
          setItems((previous) => (append ? [...previous, ...nextItems] : nextItems));
          setHasMore(Boolean(res.has_more));
          setPage(nextPage);
          setLoading(false);
          setLoadingMore(false);
          setError(null);
        })
        .catch((err: unknown) => {
          if (!isCurrent() || signal.aborted) return;
          setLoading(false);
          setLoadingMore(false);
          setError(coverErrorMessage(err, tr, "covers.galleryUnavailable"));
        });
    },
    [coversClient, target, lang, noteId, tr],
  );

  const runSearch = useCallback(
    (
      q: string,
      nextProvider: CoverProviderId,
      nextCategory: CoverCategoryFilter,
      nextPage: number,
      append: boolean,
    ) => {
      if (!coversClient || !target) {
        setError(tr("covers.offlineNotice"));
        setLoading(false);
        setLoadingMore(false);
        return;
      }
      const guard = guardRef.current!;
      const { signal, isCurrent } = guard.start();
      setError(null);
      if (append) setLoadingMore(true);
      else setLoading(true);
      const body: CoverSearchRequest = {
        target,
        provider: nextProvider,
        q,
        page: nextPage,
        lang,
        category: nextCategory,
      };
      coversClient
        .search(body, signal)
        .then((res: CoverGalleryResponse) => {
          if (!isCurrent()) return;
          const nextProviders = Array.isArray(res.providers) ? res.providers : [];
          const nextCategories = (Array.isArray(res.categories) ? res.categories : []).filter(
            (value): value is CoverCategory =>
              value === "nature" ||
              value === "architecture" ||
              value === "minimal" ||
              value === "abstract" ||
              value === "space",
          );
          setProviders(nextProviders);
          setCategories(nextCategories);
          const nextItems = Array.isArray(res.items) ? res.items : [];
          setItems((previous) => (append ? [...previous, ...nextItems] : nextItems));
          setHasMore(Boolean(res.has_more));
          setPage(nextPage);
          setLoading(false);
          setLoadingMore(false);
          setError(null);
        })
        .catch((err: unknown) => {
          if (!isCurrent() || signal.aborted) return;
          setLoading(false);
          setLoadingMore(false);
          setError(
            err instanceof TypeError
              ? tr("covers.offlineNotice")
              : coverErrorMessage(err, tr, "covers.searchFailed"),
          );
        });
    },
    [coversClient, target, lang, tr],
  );

  const resetAndLoad = useCallback(() => {
    guardRef.current?.cancel();
    opSeqRef.current += 1;
    setTab("gallery");
    setSearchInput("");
    setLocalQuery("");
    setSearchState(null);
    setCategory("all");
    setProvider("curated");
    setItems([]);
    setHasMore(false);
    setPage(1);
    setError(null);
    setComposing(false);
    composingRef.current = false;
    setBusy(null);
    setSelectingId(null);
    if (coversClient && target) loadGallery("all", 1, false);
    else {
      setLoading(false);
      setError(tr("covers.offlineNotice"));
    }
  }, [coversClient, target, loadGallery, tr]);

  useEffect(() => {
    if (!open) {
      openRef.current = false;
      guardRef.current?.cancel();
      opSeqRef.current += 1;
      setBusy(null);
      setSelectingId(null);
      return;
    }
    resetAndLoad();
    return () => {
      guardRef.current?.cancel();
      opSeqRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, targetKey, lang, coversClient]);

  useEffect(() => {
    if (!providers.length) return;
    if (!providers.some((entry) => entry.id === provider && entry.available)) {
      const first = providers.find((entry) => entry.available);
      if (first && first.id !== provider) setProvider(first.id);
    }
  }, [providers, provider]);

  useEffect(() => {
    if (!open) return;
    if (composingRef.current || composing) return;
    const handle = window.setTimeout(() => {
      setLocalQuery(searchInput.trim());
    }, 250);
    return () => window.clearTimeout(handle);
  }, [searchInput, composing, open]);

  const availableProviders = useMemo(
    () => providers.filter((entry) => entry.available && COVER_PROVIDER_IDS.includes(entry.id)),
    [providers],
  );
  const categoryChoices = useMemo<CoverCategoryFilter[]>(() => {
    const list: CoverCategoryFilter[] = ["all"];
    for (const value of categories.length ? categories : COVER_CATEGORIES) {
      if (isValidCoverCategoryFilter(value) && !list.includes(value)) list.push(value);
    }
    return list;
  }, [categories]);

  const filteredItems = useMemo(() => {
    const needle = localQuery.trim().toLowerCase();
    if (!needle) return items;
    return items.filter((item) => {
      const haystack = `${item.label ?? ""} ${item.credit?.title ?? ""} ${item.credit?.creator ?? ""}`;
      return haystack.toLowerCase().includes(needle);
    });
  }, [items, localQuery]);

  function changeCategory(next: CoverCategoryFilter) {
    if (busy) return;
    guardRef.current?.cancel();
    opSeqRef.current += 1;
    setCategory(next);
    setSearchState(null);
    setLocalQuery("");
    setPage(1);
    setItems([]);
    setHasMore(false);
    loadGallery(next, 1, false);
  }

  function explicitSearch() {
    if (composingRef.current || composing) return;
    if (busy) return;
    const q = searchInput.trim();
    if (!q) {
      setSearchState(null);
      setLocalQuery("");
      loadGallery(category, 1, false);
      return;
    }
    const nextProvider = availableProviders.some((entry) => entry.id === provider)
      ? provider
      : (availableProviders[0]?.id ?? provider);
    setSearchState({ q, provider: nextProvider, category });
    setPage(1);
    setHasMore(false);
    runSearch(q, nextProvider, category, 1, false);
  }

  function loadMore() {
    if (busy || loading || loadingMore || !hasMore) return;
    const nextPage = page + 1;
    if (searchState) {
      runSearch(searchState.q, searchState.provider, searchState.category, nextPage, true);
    } else {
      loadGallery(category, nextPage, true);
    }
  }

  function retry() {
    if (busy) return;
    if (searchState) {
      runSearch(searchState.q, searchState.provider, searchState.category, 1, false);
    } else {
      loadGallery(category, 1, false);
    }
  }

  async function applyCover(cover: string, source: "preset" | "photo", opId: number) {
    setBusy("apply");
    try {
      const result = await onApply(cover, source);
      if (!result.ok) {
        setError(result.message ?? tr("covers.errors.requestFailed"));
        if (opId === opSeqRef.current) {
          setBusy(null);
          setSelectingId(null);
        }
        return false;
      }
      if (opId === opSeqRef.current && openRef.current) onOpenChange(false);
      return true;
    } catch (err: unknown) {
      setError(coverErrorMessage(err, tr, "covers.errors.requestFailed"));
      if (opId === opSeqRef.current) {
        setBusy(null);
        setSelectingId(null);
      }
      return false;
    } finally {
      if (opId === opSeqRef.current) {
        setBusy(null);
        setSelectingId(null);
      }
    }
  }

  async function choosePreset(presetId: CoverPresetId) {
    if (busy) return;
    if (presetId === currentCover) {
      onOpenChange(false);
      return;
    }
    const opId = opSeqRef.current;
    setError(null);
    await applyCover(presetId, "preset", opId);
  }

  async function choosePhoto(item: CoverGalleryItem) {
    if (busy || !coversClient || !target) return;
    const opId = opSeqRef.current;
    setError(null);
    setBusy("select");
    setSelectingId(item.candidate_id);
    try {
      const result = await coversClient.select({
        target,
        candidate_id: item.candidate_id,
        request_id: freshCoverRequestId(),
      });
      if (opId !== opSeqRef.current || !openRef.current) return;
      await applyCover(result.cover, "photo", opId);
    } catch (err: unknown) {
      if (opId !== opSeqRef.current) return;
      setBusy(null);
      setSelectingId(null);
      setError(
        err instanceof TypeError
          ? tr("covers.offlineNotice")
          : coverErrorMessage(err, tr, "covers.errors.requestFailed"),
      );
    }
  }

  async function removeCover() {
    if (busy || !currentCover) return;
    const opId = opSeqRef.current;
    setBusy("remove");
    setError(null);
    try {
      const result = await onRemove();
      if (!result.ok) {
        setError(result.message ?? tr("covers.errors.requestFailed"));
        return;
      }
      if (opId === opSeqRef.current && openRef.current) onOpenChange(false);
    } catch (err: unknown) {
      setError(coverErrorMessage(err, tr, "covers.errors.requestFailed"));
    } finally {
      if (opId === opSeqRef.current) setBusy(null);
    }
  }

  const galleryItems = filteredItems;
  const showOffline = Boolean(error && !items.length && !loading);
  const selectedInPreset = isPresetCover(currentCover);
  const hasPhoto = isCoverHandle(currentCover);

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          guardRef.current?.cancel();
          opSeqRef.current += 1;
        }
        onOpenChange(next);
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay cover-picker-overlay" />
        <Dialog.Content
          className="radix-content dlg cover-picker-dlg"
          onEscapeKeyDown={(event) => {
            if (composingRef.current || isComposing(event)) {
              event.preventDefault();
            }
          }}
        >
          <header className="cover-picker-head">
            <div className="cover-picker-head-text">
              <Dialog.Title className="cover-picker-title">{t("covers.pickerTitle")}</Dialog.Title>
              <Dialog.Description className="cover-picker-desc">
                {t("covers.pickerDescription")}
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                className="btn icon cover-picker-close"
                aria-label={t("common.close")}
              >
                <Icon name="x" />
              </button>
            </Dialog.Close>
          </header>

          <Tabs.Root value={tab} onValueChange={setTab} className="cover-picker-tabs">
            <Tabs.List className="cover-picker-tabs-list" aria-label={t("covers.pickerTitle")}>
              <Tabs.Trigger value="gallery" className="cover-picker-tab">
                {t("covers.tabGallery")}
              </Tabs.Trigger>
              <Tabs.Trigger value="presets" className="cover-picker-tab">
                {t("covers.tabPresets")}
              </Tabs.Trigger>
            </Tabs.List>

            <Tabs.Content value="gallery" className="cover-picker-panel cover-picker-gallery-panel">
              <div className="cover-picker-filters">
                <div
                  className="cover-picker-chips"
                  role="group"
                  aria-label={t("covers.categoriesLabel")}
                >
                  {categoryChoices.map((value) => (
                    <button
                      key={value}
                      type="button"
                      className={"cover-chip" + (category === value ? " is-active" : "")}
                      aria-pressed={category === value}
                      disabled={busy !== null}
                      onClick={() => changeCategory(value)}
                    >
                      {categoryLabel(tr, value)}
                    </button>
                  ))}
                </div>
                <form
                  className="cover-picker-search"
                  role="search"
                  onSubmit={(event) => {
                    event.preventDefault();
                    explicitSearch();
                  }}
                >
                  <input
                    type="search"
                    className="field cover-search-input"
                    aria-label={t("covers.searchLabel")}
                    placeholder={t("covers.searchPlaceholder")}
                    value={searchInput}
                    onChange={(event) => {
                      setSearchInput(event.target.value);
                      setError(null);
                    }}
                    onCompositionStart={() => {
                      composingRef.current = true;
                      setComposing(true);
                    }}
                    onCompositionEnd={(event) => {
                      composingRef.current = false;
                      setComposing(false);
                      setSearchInput(event.currentTarget.value);
                    }}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter") return;
                      if (composingRef.current || composing || isComposing(event)) {
                        event.preventDefault();
                        return;
                      }
                      event.preventDefault();
                      explicitSearch();
                    }}
                  />
                  <button
                    type="submit"
                    className="btn line cover-search-btn"
                    disabled={busy !== null || composing}
                    aria-label={t("covers.searchSubmit")}
                  >
                    <Icon name="search" />
                    <span className="cover-search-btn-label">{t("covers.searchSubmit")}</span>
                  </button>
                </form>
                {availableProviders.length > 1 && (
                  <div className="cover-picker-provider">
                    <span className="cover-picker-provider-label">{t("covers.providerLabel")}</span>
                    <SelectOptionMenu
                      label={t("covers.providerLabel")}
                      value={provider}
                      options={availableProviders.map((entry) => ({
                        value: entry.id,
                        label: providerLabel(tr, entry.id),
                      }))}
                      onChange={(next) => {
                        setProvider(next as CoverProviderId);
                        setError(null);
                      }}
                      allowClear={false}
                      plain
                      disabled={busy !== null}
                      wrapperClassName="cover-provider-menu-wrap"
                      triggerClassName="field cover-provider-select"
                    />
                  </div>
                )}
              </div>

              <div className="cover-picker-results" aria-busy={loading || loadingMore}>
                {loading && galleryItems.length === 0 ? (
                  <p className="cover-picker-state" role="status" aria-live="polite">
                    {t("covers.loading")}
                  </p>
                ) : showOffline ? (
                  <p className="cover-picker-state">{t("covers.offlineNotice")}</p>
                ) : galleryItems.length === 0 ? (
                  <p className="cover-picker-state">
                    {localQuery || searchState ? t("covers.searchEmpty") : t("covers.empty")}
                  </p>
                ) : (
                  <div className="cover-picker-grid">
                    {galleryItems.map((item) => {
                      const selecting = selectingId === item.candidate_id;
                      const itemCategory = isValidCoverCategoryFilter(item.category)
                        ? item.category
                        : "all";
                      return (
                        <article
                          key={item.candidate_id}
                          className={"cover-candidate" + (selecting ? " is-selecting" : "")}
                          data-candidate-id={item.candidate_id}
                        >
                          <button
                            type="button"
                            className="cover-candidate-select"
                            disabled={busy !== null}
                            aria-label={t("covers.choosePhoto", { label: item.label })}
                            aria-busy={selecting}
                            onClick={() => void choosePhoto(item)}
                          >
                            <CandidateThumb item={item} />
                            <span className="cover-candidate-label">{item.label}</span>
                          </button>
                          <div className="cover-candidate-foot">
                            <span className="cover-candidate-category">
                              {categoryLabel(tr, itemCategory)}
                            </span>
                            <CoverCredit credit={item.credit} variant="compact" />
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
                {hasMore && galleryItems.length > 0 && (
                  <button
                    type="button"
                    className="btn line cover-picker-more"
                    disabled={busy !== null || loading || loadingMore}
                    onClick={loadMore}
                  >
                    {loadingMore ? t("covers.loadingMore") : t("covers.loadMore")}
                  </button>
                )}
              </div>
            </Tabs.Content>

            <Tabs.Content value="presets" className="cover-picker-panel cover-picker-presets-panel">
              <div className="cover-picker-presets-head">
                <span className="cover-picker-section-label">{t("covers.tabPresets")}</span>
                {hasPhoto && (
                  <span className="cover-picker-current-note">{t("covers.currentPhoto")}</span>
                )}
              </div>
              <div className="cover-preset-grid" role="group" aria-label={t("covers.tabPresets")}>
                {COVER_PRESETS.map((preset) => {
                  const selected = currentCover === preset.id;
                  const label = tr(PRESET_LABEL_KEYS[preset.id]);
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      className={"cover-preset" + (selected ? " is-active" : "")}
                      data-preset-id={preset.id}
                      style={{ background: preset.bg }}
                      aria-label={label}
                      aria-pressed={selected}
                      disabled={busy !== null}
                      onClick={() => void choosePreset(preset.id)}
                    >
                      <span className="cover-preset-name">{label}</span>
                      {selected && (
                        <span className="cover-preset-check" aria-hidden="true">
                          <Icon name="ok" />
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </Tabs.Content>
          </Tabs.Root>

          {error && (
            <div className="cover-picker-error" role="alert">
              <span>{error}</span>
              {coversClient && target && (
                <button
                  type="button"
                  className="btn line cover-picker-retry"
                  disabled={busy !== null}
                  onClick={retry}
                >
                  {t("covers.retry")}
                </button>
              )}
            </div>
          )}

          <footer className="cover-picker-foot">
            <button
              type="button"
              className="btn line cover-remove-btn"
              disabled={!currentCover || busy !== null}
              onClick={() => void removeCover()}
            >
              {t("covers.remove")}
            </button>
            <span className="cover-picker-current">
              {selectedInPreset
                ? t("covers.currentPreset")
                : hasPhoto
                  ? t("covers.currentPhoto")
                  : t("covers.noCover")}
            </span>
          </footer>
          <span className="vh" role="status" aria-live="polite">
            {busy ? t("covers.saving") : ""}
          </span>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
