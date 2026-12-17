import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import type {
  AccentHarmony,
  AppearanceConfig,
  EmailPaper,
  GlassFrost,
  PaneStyle,
  ReadingFont,
  ReadingMeasure,
  ReadingSpacing,
} from "../../contracts";
import { Icon } from "../shared/Icon";
import {
  ACCENT_SWATCHES,
  ATMOSPHERE_CATEGORIES,
  ATMOSPHERE_PRESETS,
  CUSTOM_PRESET_ID,
  EMAIL_PAPER_OPTIONS,
  clearCustomBackdropDataUrl,
  computeSidebarVisualTokens,
  computeSolarDrift,
  getAtmospherePreset,
  processCustomBackdropFile,
  readCustomBackdropDataUrl,
  resolveAccentTokens,
  resolveBackdropRender,
  resolveEmailPaper,
  type AtmosphereCategory,
  type ResolvedTheme,
} from "../shared/atmospheres";
import { DEFAULT_APPEARANCE_CONFIG } from "./configUtils";
import "./appearanceStudio.css";

export const APPEARANCE_PREVIEW_EVENT = "hearth:appearance-preview";
export const CUSTOM_BACKDROP_EVENT = "hearth:custom-backdrop-changed";

function dispatchAppearancePreview(preview: Required<AppearanceConfig> | null): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<Required<AppearanceConfig> | null>(APPEARANCE_PREVIEW_EVENT, {
      detail: preview,
    }),
  );
}

function dispatchCustomBackdropChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(CUSTOM_BACKDROP_EVENT));
}

export interface AppearanceStudioProps {
  appearance: Required<AppearanceConfig>;
  resolvedTheme: ResolvedTheme;
  onChange: (next: Required<AppearanceConfig>) => void;
}

const FROST_OPTIONS: readonly { id: GlassFrost; label: string }[] = [
  { id: "crystal", label: "Light" },
  { id: "frosted", label: "Balanced" },
  { id: "solid", label: "Deep" },
];

const PANE_STYLE_OPTIONS: readonly { id: PaneStyle; label: string }[] = [
  { id: "seamless", label: "Seamless" },
  { id: "framed", label: "Framed" },
];

const FONT_OPTIONS: readonly { id: ReadingFont; label: string }[] = [
  { id: "sans", label: "Sans" },
  { id: "serif", label: "Serif" },
  { id: "mono", label: "Mono" },
];

const SPACING_OPTIONS: readonly { id: ReadingSpacing; label: string }[] = [
  { id: "compact", label: "Compact" },
  { id: "cozy", label: "Cozy" },
  { id: "book", label: "Book" },
];

const MEASURE_OPTIONS: readonly { id: ReadingMeasure; label: string }[] = [
  { id: "narrow", label: "Narrow" },
  { id: "comfortable", label: "Balanced" },
  { id: "wide", label: "Wide" },
];

export function AppearanceStudio({
  appearance,
  resolvedTheme,
  onChange,
}: AppearanceStudioProps) {
  const [category, setCategory] = useState<"all" | AtmosphereCategory>("all");
  const [tuneOpen, setTuneOpen] = useState(false);
  const [hoveredPresetId, setHoveredPresetId] = useState<string | null>(null);
  const [customDataUrl, setCustomDataUrl] = useState<string | null>(() =>
    readCustomBackdropDataUrl(),
  );
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const previewAppearance = useMemo<Required<AppearanceConfig>>(() => {
    if (!hoveredPresetId) return appearance;
    return {
      ...appearance,
      preset: hoveredPresetId,
      daily_rotation:
        hoveredPresetId === "default" ? false : appearance.daily_rotation,
    };
  }, [appearance, hoveredPresetId]);

  const effectivePreview =
    hoveredPresetId && hoveredPresetId !== appearance.preset
      ? previewAppearance
      : null;
  const effectivePreviewKey = effectivePreview
    ? JSON.stringify(effectivePreview)
    : null;
  const lastDispatchedPreviewKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (lastDispatchedPreviewKeyRef.current === effectivePreviewKey) return;
    lastDispatchedPreviewKeyRef.current = effectivePreviewKey;
    dispatchAppearancePreview(effectivePreview);
  }, [effectivePreview, effectivePreviewKey]);

  useEffect(() => {
    return () => {
      if (lastDispatchedPreviewKeyRef.current !== null) {
        lastDispatchedPreviewKeyRef.current = null;
        dispatchAppearancePreview(null);
      }
    };
  }, []);

  const update = (patch: Partial<Required<AppearanceConfig>>) => {
    onChange({ ...appearance, ...patch });
  };

  const visiblePresets = useMemo(
    () =>
      category === "all"
        ? ATMOSPHERE_PRESETS
        : ATMOSPHERE_PRESETS.filter((p) => p.category === category),
    [category],
  );

  const miniRender = useMemo(
    () => resolveBackdropRender(previewAppearance, resolvedTheme, customDataUrl),
    [previewAppearance, resolvedTheme, customDataUrl],
  );

  const miniAccent = useMemo(
    () =>
      resolveAccentTokens(
        previewAppearance.accent,
        miniRender.presetId,
        resolvedTheme,
        previewAppearance.custom_accent_hue,
      ),
    [
      previewAppearance.accent,
      previewAppearance.custom_accent_hue,
      miniRender.presetId,
      resolvedTheme,
    ],
  );

  const miniPaper = useMemo(
    () =>
      resolveEmailPaper(
        previewAppearance.email_paper,
        miniRender.presetId,
        resolvedTheme,
        previewAppearance.custom_accent_hue,
      ),
    [
      previewAppearance.email_paper,
      previewAppearance.custom_accent_hue,
      miniRender.presetId,
      resolvedTheme,
    ],
  );

  const miniVisual = useMemo(
    () =>
      miniRender.active
        ? computeSidebarVisualTokens(previewAppearance, miniRender.presetId, resolvedTheme)
        : null,
    [previewAppearance, miniRender.active, miniRender.presetId, resolvedTheme],
  );

  const activePresetLabel =
    previewAppearance.preset === CUSTOM_PRESET_ID
      ? "Your Photo"
      : getAtmospherePreset(miniRender.presetId).name;

  const solarPhase = useMemo(() => computeSolarDrift().phase, []);

  const isDefaultAppearance =
    appearance.preset === DEFAULT_APPEARANCE_CONFIG.preset &&
    appearance.frost === DEFAULT_APPEARANCE_CONFIG.frost &&
    appearance.blur === DEFAULT_APPEARANCE_CONFIG.blur &&
    appearance.scrim === DEFAULT_APPEARANCE_CONFIG.scrim &&
    appearance.accent === DEFAULT_APPEARANCE_CONFIG.accent &&
    appearance.pane_style === DEFAULT_APPEARANCE_CONFIG.pane_style &&
    appearance.solar_drift === DEFAULT_APPEARANCE_CONFIG.solar_drift &&
    appearance.daily_rotation === DEFAULT_APPEARANCE_CONFIG.daily_rotation &&
    appearance.ambient_motion === DEFAULT_APPEARANCE_CONFIG.ambient_motion &&
    appearance.inbox_zero_reveal === DEFAULT_APPEARANCE_CONFIG.inbox_zero_reveal;

  const handleSelectPreset = (id: string) => {
    setHoveredPresetId(null);
    setUploadError(null);
    if (id === "default") {
      update({ preset: "default", daily_rotation: false });
      return;
    }
    update({ preset: id });
  };

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setUploading(true);
    setUploadError(null);
    try {
      const processed = await processCustomBackdropFile(file);
      setCustomDataUrl(processed.dataUrl);
      dispatchCustomBackdropChanged();
      update({
        preset: CUSTOM_PRESET_ID,
        daily_rotation: false,
        custom_accent_hue: processed.accentHue,
      });
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : "Could not import photo.");
    } finally {
      setUploading(false);
    }
  };

  const handleRemoveCustomPhoto = () => {
    clearCustomBackdropDataUrl();
    setCustomDataUrl(null);
    setUploadError(null);
    dispatchCustomBackdropChanged();
    if (appearance.preset === CUSTOM_PRESET_ID) {
      update({ preset: "default", custom_accent_hue: null });
    }
  };

  const miniBgImage = miniRender.active
    ? miniRender.imageUrl
      ? `url("${miniRender.imageUrl}"), ${miniRender.fallback}`
      : miniRender.fallback
    : resolvedTheme === "dark"
      ? ATMOSPHERE_PRESETS[0].fallbackDark
      : ATMOSPHERE_PRESETS[0].fallbackLight;

  const miniPaperBg = miniPaper.isDarkCanvas
    ? miniPaper.darkTargets?.canvas ?? "#17191d"
    : miniPaper.lightPalette?.canvas ?? "#ffffff";
  const miniPaperFg = miniPaper.isDarkCanvas
    ? miniPaper.darkTargets?.text ?? "#e6e9ee"
    : miniPaper.lightPalette?.text ?? "#16191e";
  const miniPaperBorder = miniPaper.isDarkCanvas
    ? miniPaper.darkTargets?.border ?? "rgba(235, 240, 248, 0.14)"
    : miniPaper.lightPalette?.border ?? "rgba(22, 26, 34, 0.12)";
  const miniAccentColor =
    miniAccent?.accent ?? (resolvedTheme === "dark" ? "#6a7280" : "#2d333d");

  const miniFontFamily =
    previewAppearance.reading_font === "serif"
      ? '"New York", Georgia, serif'
      : previewAppearance.reading_font === "mono"
        ? "var(--font-mono)"
        : "var(--font-sans)";

  return (
    <>
      <section
        className="hearth-section-card hearth-atmo-section"
        data-setting-id="layout-atmospheres"
        data-testid="atmospheres-settings-card"
        aria-label="Atmospheres and backdrops"
      >
        <div className="hearth-section-head">
          <span className="hearth-section-title">Atmospheres</span>
          <div className="hearth-atmo-head-right">
            <span className="hearth-badge hearth-badge-neutral">100% offline</span>
            {!isDefaultAppearance && (
              <button
                type="button"
                className="hearth-dark-email-clear"
                onClick={() =>
                  update({
                    preset: DEFAULT_APPEARANCE_CONFIG.preset,
                    frost: DEFAULT_APPEARANCE_CONFIG.frost,
                    blur: DEFAULT_APPEARANCE_CONFIG.blur,
                    scrim: DEFAULT_APPEARANCE_CONFIG.scrim,
                    accent: DEFAULT_APPEARANCE_CONFIG.accent,
                    pane_style: DEFAULT_APPEARANCE_CONFIG.pane_style,
                    solar_drift: DEFAULT_APPEARANCE_CONFIG.solar_drift,
                    daily_rotation: DEFAULT_APPEARANCE_CONFIG.daily_rotation,
                    ambient_motion: DEFAULT_APPEARANCE_CONFIG.ambient_motion,
                    inbox_zero_reveal: DEFAULT_APPEARANCE_CONFIG.inbox_zero_reveal,
                  })
                }
              >
                Reset
              </button>
            )}
          </div>
        </div>

        <p className="hearth-section-copy">
          Frame your sidebar with a crisp offline scene and matching key accents while
          keeping your message list and reader sharp. Hover any tile to preview live.
        </p>

        {/* Live miniature workspace preview */}
        <div
          className={`hearth-atmo-stage${previewAppearance.pane_style === "framed" ? " is-framed" : ""}${miniRender.active ? " has-scene" : ""}`}
          data-frost={previewAppearance.frost}
          data-stage-theme={resolvedTheme}
          aria-hidden="true"
        >
          {previewAppearance.pane_style === "framed" && miniRender.active && (
            <div
              className="hearth-atmo-stage-bg"
              style={{
                backgroundImage: miniBgImage,
                backgroundPosition: miniRender.position,
                filter: `blur(${Math.round((previewAppearance.blur / 100) * 3)}px) ${miniRender.solarFilter}`,
              }}
            />
          )}
          <div className="hearth-atmo-stage-shell">
            {miniRender.active &&
              previewAppearance.pane_style !== "framed" &&
              miniVisual &&
              miniVisual.accentGradient !== "none" && (
                <span
                  className="hearth-atmo-stage-accent-line"
                  style={{ backgroundImage: miniVisual.accentGradient }}
                />
              )}
            <div
              className={`hearth-atmo-stage-sidebar${miniRender.active ? " is-scenic" : ""}`}
              style={
                miniRender.active && miniVisual
                  ? {
                      backgroundImage: `${miniVisual.sidebarScrim}, ${miniRender.solarOverlay === "transparent" ? "none" : miniRender.solarOverlay}, ${miniBgImage}`,
                      backgroundPosition: `center, center, ${miniRender.position}`,
                      backgroundSize: "cover, cover, cover",
                    }
                  : undefined
              }
            >
              <span
                className="hearth-atmo-stage-cta"
                style={{ background: miniAccentColor }}
              />
              <span className="hearth-atmo-stage-line is-active" />
              <span className="hearth-atmo-stage-line" />
              <span className="hearth-atmo-stage-line is-short" />
            </div>
            <div
              className="hearth-atmo-stage-list"
              style={miniVisual ? { background: miniVisual.listTint } : undefined}
            >
              <div className="hearth-atmo-stage-row is-selected">
                <i style={{ background: miniAccentColor }} />
                <div>
                  <span className="hearth-atmo-stage-line" />
                  <span className="hearth-atmo-stage-line is-short is-muted" />
                </div>
              </div>
              <div className="hearth-atmo-stage-row">
                <div>
                  <span className="hearth-atmo-stage-line is-short" />
                  <span className="hearth-atmo-stage-line is-muted" />
                </div>
              </div>
              <div className="hearth-atmo-stage-row">
                <div>
                  <span className="hearth-atmo-stage-line" />
                  <span className="hearth-atmo-stage-line is-short is-muted" />
                </div>
              </div>
            </div>
            <div
              className="hearth-atmo-stage-reader"
              style={miniVisual ? { background: miniVisual.readerTint } : undefined}
            >
              <div
                className={`hearth-atmo-stage-paper${miniPaper.frosted ? " is-frosted" : ""}`}
                style={{
                  background: miniPaper.frosted
                    ? undefined
                    : miniPaperBg,
                  color: miniPaperFg,
                  borderColor: miniPaperBorder,
                  fontFamily: miniFontFamily,
                }}
              >
                <span className="hearth-atmo-stage-subject">
                  {activePresetLabel}
                </span>
                <span
                  className="hearth-atmo-stage-copy"
                  style={{
                    lineHeight:
                      previewAppearance.reading_spacing === "compact"
                        ? 1.25
                        : previewAppearance.reading_spacing === "book"
                          ? 1.65
                          : 1.45,
                  }}
                >
                  Quiet inbox, calm reading.
                </span>
              </div>
            </div>
          </div>
          {appearance.daily_rotation && appearance.preset !== "default" && (
            <span className="hearth-atmo-stage-pill">
              <Icon name="refresh" size={12} />
              <span>Daily · {activePresetLabel}</span>
            </span>
          )}
        </div>

        {/* Category filter pills */}
        <div
          className="hearth-atmo-pills"
          role="tablist"
          aria-label="Atmosphere collections"
        >
          {ATMOSPHERE_CATEGORIES.map((cat) => {
            const active = category === cat.id;
            return (
              <button
                key={cat.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`hearth-atmo-pill${active ? " is-selected" : ""}`}
                onClick={() => setCategory(cat.id)}
              >
                {cat.label}
              </button>
            );
          })}
        </div>

        {/* Preset gallery grid */}
        <div
          className="hearth-atmo-grid"
          onMouseLeave={() => setHoveredPresetId(null)}
        >
          {visiblePresets.map((preset) => {
            const selected = appearance.preset === preset.id;
            const thumbBg = preset.imageUrl
              ? `url("${preset.imageUrl}"), ${resolvedTheme === "dark" ? preset.fallbackDark : preset.fallbackLight}`
              : resolvedTheme === "dark"
                ? preset.fallbackDark
                : preset.fallbackLight;
            return (
              <button
                key={preset.id}
                type="button"
                aria-pressed={selected}
                data-testid={`atmosphere-preset-${preset.id}`}
                className={`hearth-atmo-card${selected ? " is-selected" : ""}`}
                onMouseEnter={() => setHoveredPresetId(preset.id)}
                onFocus={() => setHoveredPresetId(preset.id)}
                onBlur={() => setHoveredPresetId(null)}
                onClick={() => handleSelectPreset(preset.id)}
              >
                <span
                  className={`hearth-atmo-thumb${preset.procedural ? ` is-${preset.id}` : ""}`}
                  style={{
                    backgroundImage: thumbBg,
                    backgroundPosition: preset.position ?? "center",
                  }}
                >
                  {selected && (
                    <span className="hearth-atmo-check" aria-hidden="true">
                      <Icon name="check" size={12} />
                    </span>
                  )}
                </span>
                <span className="hearth-atmo-meta">
                  <span className="hearth-atmo-name">{preset.name}</span>
                  <span className="hearth-atmo-sub">{preset.subtitle}</span>
                </span>
              </button>
            );
          })}

          {/* Custom local photo tile */}
          {category === "all" && (
            <div
              className={`hearth-atmo-card hearth-atmo-custom${appearance.preset === CUSTOM_PRESET_ID ? " is-selected" : ""}`}
            >
              <button
                type="button"
                className="hearth-atmo-custom-trigger"
                disabled={uploading}
                data-testid="atmosphere-custom-upload"
                onClick={() => {
                  if (customDataUrl && appearance.preset !== CUSTOM_PRESET_ID) {
                    handleSelectPreset(CUSTOM_PRESET_ID);
                  } else {
                    fileInputRef.current?.click();
                  }
                }}
                onMouseEnter={() => {
                  if (customDataUrl) setHoveredPresetId(CUSTOM_PRESET_ID);
                }}
              >
                <span
                  className="hearth-atmo-thumb hearth-atmo-thumb-custom"
                  style={
                    customDataUrl
                      ? { backgroundImage: `url("${customDataUrl}")` }
                      : undefined
                  }
                >
                  {!customDataUrl && <Icon name="upload" size={16} />}
                  {appearance.preset === CUSTOM_PRESET_ID && (
                    <span className="hearth-atmo-check" aria-hidden="true">
                      <Icon name="check" size={12} />
                    </span>
                  )}
                </span>
                <span className="hearth-atmo-meta">
                  <span className="hearth-atmo-name">
                    {uploading ? "Importing…" : "Your Photo"}
                  </span>
                  <span className="hearth-atmo-sub">
                    {customDataUrl ? "Stored locally · EXIF stripped" : "Local image file"}
                  </span>
                </span>
              </button>
              {customDataUrl && (
                <div className="hearth-atmo-custom-actions">
                  <button
                    type="button"
                    className="hearth-atmo-mini-btn"
                    title="Replace photo"
                    aria-label="Replace custom photo"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Icon name="image" size={12} />
                  </button>
                  <button
                    type="button"
                    className="hearth-atmo-mini-btn"
                    title="Remove photo"
                    aria-label="Remove custom photo"
                    onClick={handleRemoveCustomPhoto}
                  >
                    <Icon name="trash" size={12} />
                  </button>
                </div>
              )}
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                className="hearth-sr-only"
                aria-label="Choose a local backdrop photo"
                onChange={(e) => void handleFileChange(e)}
              />
            </div>
          )}
        </div>

        {uploadError && (
          <p className="hearth-atmo-error" role="alert">
            {uploadError}
          </p>
        )}

        {/* Expandable tuning drawer */}
        <div className="hearth-atmo-tune-wrap">
          <button
            type="button"
            className="hearth-atmo-tune-toggle"
            aria-expanded={tuneOpen}
            data-testid="atmosphere-tune-toggle"
            onClick={() => setTuneOpen((open) => !open)}
          >
            <span>Tune scene, color &amp; mood</span>
            <span className={`hearth-atmo-chevron${tuneOpen ? " is-open" : ""}`} aria-hidden="true">
              <Icon name="chevronDown" size={12} />
            </span>
          </button>

          {tuneOpen && (
            <div className="hearth-atmo-tune-body">
              <div className="hearth-atmo-tune-row">
                <div className="hearth-atmo-tune-field">
                  <span className="hearth-field-heading">Sidebar tint</span>
                  <div className="hearth-segmented" role="radiogroup" aria-label="Sidebar tint">
                    {FROST_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        role="radio"
                        aria-checked={appearance.frost === opt.id}
                        className="hearth-segmented-btn"
                        onClick={() => update({ frost: opt.id })}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="hearth-atmo-tune-field">
                  <span className="hearth-field-heading">Pane style</span>
                  <div className="hearth-segmented" role="radiogroup" aria-label="Pane style">
                    {PANE_STYLE_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        role="radio"
                        aria-checked={appearance.pane_style === opt.id}
                        className="hearth-segmented-btn"
                        onClick={() => update({ pane_style: opt.id })}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="hearth-atmo-tune-field">
                <span className="hearth-field-heading">Accent harmony</span>
                <div
                  className="hearth-atmo-swatches"
                  role="radiogroup"
                  aria-label="Accent harmony"
                >
                  {ACCENT_SWATCHES.map((swatch) => {
                    const selected = appearance.accent === swatch.id;
                    return (
                      <button
                        key={swatch.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-label={swatch.label}
                        data-testid={`accent-swatch-${swatch.id}`}
                        className={`hearth-atmo-swatch${selected ? " is-selected" : ""}`}
                        onClick={() => update({ accent: swatch.id as AccentHarmony })}
                      >
                        <span
                          className="hearth-atmo-swatch-dot"
                          style={{ background: swatch.swatchColor }}
                        />
                        <span>{swatch.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="hearth-atmo-sliders">
                <label className="hearth-atmo-slider">
                  <span className="hearth-atmo-slider-head">
                    <span>Backdrop blur (Framed &amp; empty reader)</span>
                    <span className="tabular">{appearance.blur}%</span>
                  </span>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={5}
                    value={appearance.blur}
                    disabled={
                      appearance.pane_style !== "framed" && !appearance.inbox_zero_reveal
                    }
                    onChange={(e) => update({ blur: Number(e.target.value) })}
                  />
                </label>

                <label className="hearth-atmo-slider">
                  <span className="hearth-atmo-slider-head">
                    <span>Readability dim</span>
                    <span className="tabular">{appearance.scrim}%</span>
                  </span>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={5}
                    value={appearance.scrim}
                    onChange={(e) => update({ scrim: Number(e.target.value) })}
                  />
                </label>
              </div>

              <div className="hearth-atmo-checks">
                <label className="hearth-dark-email-check">
                  <input
                    type="checkbox"
                    checked={appearance.solar_drift}
                    onChange={(e) => update({ solar_drift: e.target.checked })}
                  />
                  <span>
                    Solar drift — shift mood across dawn, day, dusk, and night using
                    your local clock (currently {solarPhase})
                  </span>
                </label>

                <label className="hearth-dark-email-check">
                  <input
                    type="checkbox"
                    checked={appearance.daily_rotation}
                    disabled={
                      appearance.preset === "default" ||
                      appearance.preset === CUSTOM_PRESET_ID
                    }
                    onChange={(e) => update({ daily_rotation: e.target.checked })}
                  />
                  <span>Daily rotation — pick a fresh bundled scene each morning</span>
                </label>

                <label className="hearth-dark-email-check">
                  <input
                    type="checkbox"
                    checked={appearance.ambient_motion}
                    onChange={(e) => update({ ambient_motion: e.target.checked })}
                  />
                  <span>
                    Subtle ambient motion — slow drift in Framed &amp; empty reader
                    (pauses when unfocused; honors Reduced Motion)
                  </span>
                </label>

                <label className="hearth-dark-email-check">
                  <input
                    type="checkbox"
                    checked={appearance.inbox_zero_reveal}
                    onChange={(e) => update({ inbox_zero_reveal: e.target.checked })}
                  />
                  <span>
                    Open the window when empty — reveal the clear scene when no thread
                    is selected
                  </span>
                </label>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Paper & Ink — local email reading & compose desk */}
      <section
        className="hearth-section-card"
        data-setting-id="layout-paper-ink"
        data-testid="paper-ink-settings-card"
        aria-label="Paper and Ink email reading"
      >
        <div className="hearth-section-head">
          <span className="hearth-section-title">Paper &amp; Ink</span>
          <span className="hearth-badge hearth-badge-neutral">Local view only</span>
        </div>

        <p className="hearth-section-copy">
          Personalize how emails look when you read them. Stored HTML is never altered,
          and outbound messages always send standard email.
        </p>

        <div
          className="hearth-paper-grid"
          role="radiogroup"
          aria-label="Email reading paper"
        >
          {EMAIL_PAPER_OPTIONS.map((opt) => {
            const selected = appearance.email_paper === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={selected}
                data-testid={`email-paper-${opt.id}`}
                className={`hearth-paper-card${selected ? " is-selected" : ""}`}
                onClick={() => update({ email_paper: opt.id as EmailPaper })}
              >
                <span
                  className="hearth-paper-sample"
                  style={{
                    background: opt.previewBg,
                    color: opt.previewFg,
                    borderColor: opt.previewBorder,
                  }}
                >
                  Aa
                </span>
                <span className="hearth-paper-label">{opt.label}</span>
                <span className="hearth-paper-sub">{opt.subtitle}</span>
              </button>
            );
          })}
        </div>

        <div className="hearth-atmo-tune-row hearth-paper-voice-row">
          <div className="hearth-atmo-tune-field">
            <span className="hearth-field-heading">Reading font</span>
            <div className="hearth-segmented" role="radiogroup" aria-label="Reading font">
              {FONT_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={appearance.reading_font === opt.id}
                  className="hearth-segmented-btn"
                  onClick={() => update({ reading_font: opt.id })}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="hearth-atmo-tune-field">
            <span className="hearth-field-heading">Line spacing</span>
            <div className="hearth-segmented" role="radiogroup" aria-label="Line spacing">
              {SPACING_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={appearance.reading_spacing === opt.id}
                  className="hearth-segmented-btn"
                  onClick={() => update({ reading_spacing: opt.id })}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="hearth-atmo-tune-field">
            <span className="hearth-field-heading">Reading width</span>
            <div className="hearth-segmented" role="radiogroup" aria-label="Reading width">
              {MEASURE_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={appearance.reading_measure === opt.id}
                  className="hearth-segmented-btn"
                  onClick={() => update({ reading_measure: opt.id })}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="hearth-atmo-checks hearth-paper-checks">
          <label className="hearth-dark-email-check">
            <input
              type="checkbox"
              checked={appearance.paper_grain}
              onChange={(e) => update({ paper_grain: e.target.checked })}
            />
            <span>Subtle paper grain texture on reading surfaces</span>
          </label>

          <label className="hearth-dark-email-check">
            <input
              type="checkbox"
              checked={appearance.focus_desk}
              onChange={(e) => update({ focus_desk: e.target.checked })}
            />
            <span>Focus desk — softly dim and blur the workspace while composing</span>
          </label>
        </div>
      </section>
    </>
  );
}
