import { ModelPicker } from "../ModelPicker.js";
import type { ModelPickerContext } from "../../model-picker.js";
import React, { useId, useLayoutEffect, useRef, type ReactNode, type Ref } from "react";
import { CopyButton, Spinner } from "../common.js";
import { FieldError } from "../FieldError.js";
import { CheckIcon, ChevronRightIcon } from "../Icons.js";
import { Notice } from "../Notice.js";
import { affixSuffixRef } from "./affix-suffix.js";
import { BusyButton } from "./BusyButton.js";
import { SegmentedControl, Select, type SelectOption } from "./ChoiceControls.js";

/**
 * Setting rows (docs/design-system.md §8.2): ONE grid for every preference, wherever it is shown.
 *
 *     Title                                              [ control 240 ]
 *     Description, one line of --text-dim 12px.
 *
 * Every row is `.setting-row`: a text cell and a fixed control column, `minmax(0, 1fr)
 * var(--setting-control-w, 240px)`. There is no leading gutter: an icon sits INSIDE the text cell, so
 * every title in a group starts at one left edge and every control ends at one right edge. Rows had
 * an empty first cell, static rows had none, and controls sat in 220px or 260px columns or at the far
 * edge, so titles and controls never lined up (#2947).
 *
 * The row kinds are thin wrappers over that grid, each with the affordance that says what kind of
 * control it is before you read the label: a track (`SwitchRow`), pills (`SegmentedRow`), a value
 * with a caret (`SelectRow`), a field with its unit (`NumberRow`), a value with Copy (`ValueRow`), a
 * chevron (`LinkRow`), a button (`ActionRow`), or nothing (`StaticRow`). An off switch, an unselected
 * radio and a navigation link once rendered pixel-identically; a row says what it is.
 *
 * ONE ROW PER SETTING: a one-of-N choice is one row whose control holds every option (pills for a
 * handful of short labels, a listbox when options need a description or a decoration to choose
 * between), never a stack of rows carrying one option each. Both delegate to `ChoiceControls` rather
 * than restating its keyboard contract.
 *
 * Under a 560px CONTAINER the control drops under its text at full width; switch, link and action
 * rows keep their control trailing. The container is the group's surface (`SettingsGroup`), not the
 * viewport, so the rule holds in the settings panel, a dialog and a detail pane alike.
 */

/**
 * A row's classes and its states. Each caller writes its classes out whole ("setting-row
 * setting-row-switch setting-row-trailing"), so every class a row renders is a literal argument here;
 * `setting-row-trailing` keeps the control beside the text in a narrow container.
 */
function rowClass(classes: string, { disabled, failed, extra }: { disabled?: boolean; failed?: boolean; extra?: string } = {}): string {
  return [classes, extra, disabled && "is-disabled", failed && "is-failed"].filter(Boolean).join(" ");
}

/** How long an instant setting's "Saved" check stays on its row (§8.6). */
export const SAVED_MS = 2000;

/** The quiet "Saved" check (§8.6). Hidden from assistive technology: the row's status region says it. */
function SavedCheck() {
  return <span className="setting-row-saved" aria-hidden="true"><CheckIcon size={14} />Saved</span>;
}

/** What a row's polite status region says: the Saved check, or a failure the row shows in place. */
function rowStatus(title: string, saved?: boolean, failure?: RowFailure | null): string {
  if (saved) return `${title} saved`;
  if (failure) return [`${title} not saved.`, failure.message, failure.detail].filter(Boolean).join(" ");
  return "";
}

interface RowTextProps {
  title: string;
  /** So a control can be named by the title alone. */
  titleId?: string;
  /** A 16px icon before the title, inside the text cell, so titles still share one left edge. */
  icon?: ReactNode;
  /** A short flag after the title ("Custom"), outside the title so it is not part of the name. */
  badge?: ReactNode;
  description?: ReactNode;
  /** So a row whose control is a separate element can point at this sentence. */
  descriptionId?: string;
  /** For a sentence the row's control already carries: exposed twice, it is announced twice. */
  descriptionHidden?: boolean;
  /**
   * A failed change, shown in place of the description (§8.5). `undefined` is a row that cannot
   * fail; `null` one that has not.
   */
  failure?: ReactNode;
  /** A change is saving: a 12px spinner leads the description, or `busyLabel` replaces it. */
  busy?: boolean;
  busyLabel?: ReactNode;
  /** The Saved check at the end of the text cell, for a control that fills its column. */
  saved?: boolean;
  /** Why the row cannot be operated, a line of its own under the description (§11.3). */
  reason?: ReactNode;
  reasonId?: string;
}

/**
 * The text cell. A sentence that replaces the description (a failure, a busy label) is drawn in the
 * same cell over the description, which stays in the layout underneath, hidden, so the row keeps its
 * height and nothing below it moves.
 */
function RowText({
  title, titleId, icon, badge, description, descriptionId, descriptionHidden, failure, busy, busyLabel, saved, reason, reasonId,
}: RowTextProps) {
  // With no sentence of its own the busy row still says what is happening.
  const busyText = busy ? busyLabel ?? (description ? undefined : "Saving…") : undefined;
  const replacement = failure || (busyText !== undefined ? <><Spinner decorative />{busyText}</> : null);
  const titleNode = <span className="setting-row-title" id={titleId}>{title}</span>;
  const descriptionNode = description && (
    <span className="setting-row-desc" id={descriptionId} aria-hidden={Boolean(replacement) || descriptionHidden || undefined}>
      {busy && !replacement && <Spinner decorative />}
      {description}
    </span>
  );
  const slotted = failure !== undefined || replacement;
  return (
    <span className="setting-row-text">
      {icon && <span className="setting-row-icon" aria-hidden="true">{icon}</span>}
      <span className="setting-row-label">
        {badge ? <span className="setting-row-title-line">{titleNode}{badge}</span> : titleNode}
        {slotted ? (
          <span className={`setting-row-desc-slot${failure ? " is-failed" : replacement ? " is-busy" : ""}`}>
            {descriptionNode}
            {replacement && (
              // The busy sentence has an id of its own, so a control can be described by what is
              // happening rather than by the hidden sentence it covers.
              <span
                className={failure ? "setting-row-desc setting-row-failure" : "setting-row-desc"}
                id={!failure && descriptionId ? `${descriptionId}-busy` : undefined}
              >
                {replacement}
              </span>
            )}
          </span>
        ) : descriptionNode}
        {reason && <span className="setting-row-reason" id={reasonId}>{reason}</span>}
      </span>
      {saved && <SavedCheck />}
    </span>
  );
}

/**
 * An invalid value's `FieldError` in the description's place (§8.5): where the row's sentence is the
 * field's helper, the error replaces it rather than showing beside it, and the row keeps its height.
 */
function descriptionError(id: string, error: string | null | undefined): ReactNode {
  return error ? <FieldError as="span" id={id}>{error}</FieldError> : null;
}

/** A failed change in place of the description (§8.5): the sentence, then Try Again. */
function FailureSentence({ id, failure }: { id: string; failure: RowFailure }) {
  return (
    <>
      <span id={id} title={failure.detail}>{failure.message}</span>{" "}
      <button type="button" className="link setting-row-retry" onClick={failure.onRetry}>Try Again</button>
    </>
  );
}

/**
 * The §8.2 grid with any control, for a setting none of the row kinds fits. Prefer a row kind: each
 * one carries its control's affordance and accessible names.
 *
 * `trailing` keeps the control beside the text in a narrow container, as switch, link and action rows
 * do; otherwise it drops under the text at full width.
 *
 * `failure` shows a failed read or change in place of the description with Try Again (§8.5), as
 * `SwitchRow` does, for a row that has no value to show until it succeeds. The caller announces it.
 *
 * `error` is an invalid value in an editor that saves several rows at once (§8.5): a `FieldError` in
 * the description's place, with `errorId` so the caller's field can be `aria-invalid` and point at it.
 */
export function SettingRow({
  title,
  titleId,
  icon,
  badge,
  description,
  descriptionId,
  control,
  trailing,
  disabled,
  busy,
  busyLabel,
  saved,
  failure,
  error,
  errorId,
  className,
}: Omit<RowTextProps, "failure" | "descriptionHidden" | "reason" | "reasonId"> & {
  control?: ReactNode;
  trailing?: boolean;
  disabled?: boolean;
  failure?: RowFailure | null;
  error?: string | null;
  errorId?: string;
  className?: string;
}) {
  const id = useId();
  const fieldError = descriptionError(errorId ?? `${id}-error`, error);
  return (
    <div className={rowClass(trailing ? "setting-row setting-row-trailing" : "setting-row", { disabled, extra: className })} aria-busy={busy || undefined}>
      <RowText
        title={title}
        titleId={titleId}
        icon={icon}
        badge={badge}
        description={description}
        descriptionId={descriptionId}
        busy={busy && !failure}
        busyLabel={busyLabel}
        saved={saved}
        failure={fieldError ?? (failure === undefined ? undefined : failure && <FailureSentence id={`${id}-failure`} failure={failure} />)}
      />
      {control && <span className="setting-row-control">{control}</span>}
      {saved !== undefined && <span className="sr-only" role="status">{rowStatus(title, saved)}</span>}
    </div>
  );
}

/** What every instant row's status props mean. */
interface InstantRowProps {
  /** The change is saving. The control keeps the confirmed value; the description says so. */
  busy?: boolean;
  /** The sentence while busy. Without one, a spinner leads the row's own description. */
  busyLabel?: ReactNode;
  /** The Saved check (§8.6): on when the change is confirmed, off `SAVED_MS` later. */
  saved?: boolean;
}

/** One setting, every option visible. The unselected pills are pills, never blank space. */
export function SegmentedRow({
  title,
  description,
  options,
  value,
  disabled,
  disabledReason,
  onChange,
  label,
  describedBy,
  error,
  invalid,
  block,
  badge,
  busy,
  busyLabel,
  saved,
}: InstantRowProps & {
  title: string;
  /** A short mark after the title (a draft's "Changed" with its reset), outside the title's name. */
  badge?: ReactNode;
  /** Shown only when the selected option has nothing to say for itself — see below. */
  description?: ReactNode;
  /**
   * An option that cannot be chosen here keeps its place, in the arrow order, and its
   * `disabledReason` replaces the row's description while it is not the selected one.
   */
  options: ReadonlyArray<{ value: string; label: string; description?: string; disabled?: boolean; disabledReason?: string }>;
  value: string;
  disabled?: boolean;
  /**
   * Why the row cannot be operated, rendered under the pills and associated with the group. A
   * row-level disable is every option at once, so the primitive reads it as ONE reason for the whole
   * group rather than five identical tooltips (§11.3: an unavailable setting still explains itself).
   */
  disabledReason?: string;
  onChange: (value: string) => void;
  /** The group’s accessible name, where the row’s title is not the right one. Defaults to the title. */
  label?: string;
  /** The id of text outside the row that describes the group, such as a form's error for it. */
  describedBy?: string;
  /** A form's error for this choice (§8.5), under the pills: a `FieldError` the caller renders. */
  error?: ReactNode;
  /** The group is what that error is about, and `describedBy` names it. */
  invalid?: boolean;
  /** The pills fill the control column as equal options (`.seg.block`, §10.2). */
  block?: boolean;
}) {
  /*
   * The SELECTED option’s description becomes the row’s, rather than being dropped.
   *
   * Each option owns a sentence and a pill is too small to carry one. Showing the selected one keeps
   * the row a single line and makes the sentence track the choice — it answers "what am I getting?",
   * which is the question someone reading their own settings actually has.
   *
   * An unavailable option's reason outranks it: a pill that cannot be pressed says why where the
   * row's sentence is, rather than in a tooltip touch cannot reach (§11.3).
   */
  const selected = options.find((option) => option.value === value);
  const unavailable = disabled ? undefined
    : options.find((option) => option.disabled && option.disabledReason && option.value !== value);
  const optionSentence = unavailable?.disabledReason ?? selected?.description;
  return (
    <div className={rowClass("setting-row", { disabled })} aria-busy={busy || undefined}>
      <RowText
        title={title}
        badge={badge}
        description={optionSentence ?? description}
        // The pills carry the same sentence, referenced from the radio it belongs to. Left exposed
        // here as well it is announced twice. A row-level description with no option behind it is
        // nobody else’s, and stays exposed.
        descriptionHidden={Boolean(optionSentence)}
        busy={busy}
        busyLabel={busyLabel}
        saved={saved}
      />
      <span className="setting-row-control">
        <SegmentedControl
          label={label ?? title}
          value={value}
          onChange={onChange}
          className={block ? "block" : undefined}
          describedBy={describedBy}
          invalid={invalid}
          // `disabled` is per OPTION in the primitive, which keeps an unavailable choice in the roving
          // order and able to explain itself. A row-level disable is every option at once — and the
          // reason travels with it.
          options={options.map((option) => ({
            value: option.value,
            label: option.label,
            // An unavailable option is described by why, so arrowing onto it says so.
            description: !disabled && option.disabled && option.disabledReason ? option.disabledReason : option.description,
            disabled: disabled || option.disabled,
            disabledReason: disabled ? disabledReason : option.disabledReason,
          }))}
        />
        {error}
      </span>
      {saved !== undefined && <span className="sr-only" role="status">{rowStatus(title, saved)}</span>}
    </div>
  );
}

/** A listbox wide enough to read its options' descriptions on one or two lines (§8.3, §9.1). */
const DESCRIBED_MENU_WIDTH_PX = 360;

/**
 * Too many options to show at once, or options that need a decoration to tell apart.
 *
 * The control is the shared `Select`, so the closed row STATES the current value rather than only
 * naming the setting. Its list is at least as wide as the trigger and 280px, and 360px when options
 * carry descriptions, by default rather than per caller.
 *
 * An invalid value, in an editor that saves several rows at once, is `aria-invalid` with a
 * `FieldError` under the trigger (§8.5), as `NumberRow`'s is.
 */
export function SelectRow({
  title,
  description,
  options,
  value,
  disabled,
  disabledReason,
  error,
  onChange,
  onPreview,
  label,
  menuWidth,
  estimatedOptionHeight,
  modelPicker,
  badge,
  busy,
  busyLabel,
  saved,
}: InstantRowProps & {
  title: string;
  /** A short mark after the title, outside the title's name. */
  badge?: ReactNode;
  description?: ReactNode;
  options: readonly SelectOption<string>[];
  value: string;
  disabled?: boolean;
  /** Why the row cannot be operated: visible under the control and part of its description. */
  disabledReason?: string;
  /** One sentence that says what is wrong with the value and how to fix it. */
  error?: string | null;
  onChange: (value: string) => void;
  /** For a setting whose effect can be shown while the list is browsed. See `Select`. */
  onPreview?: (value: string | null) => void;
  label?: string;
  menuWidth?: number;
  estimatedOptionHeight?: number;
  modelPicker?: ModelPickerContext;
}) {
  // The trigger names the setting and its value; the sentence beside it is pointed at, so tabbing
  // straight to the control still reaches it. `useId` rather than the title: two pickers titled the
  // same would share one target.
  const id = useId();
  const descriptionId = `${id}-desc`;
  const reasonId = `${id}-reason`;
  const errorId = `${id}-error`;
  const reason = disabled && disabledReason ? disabledReason : undefined;
  const describedBy = [error ? errorId : null, description ? descriptionId : null, reason ? reasonId : null]
    .filter(Boolean).join(" ") || undefined;
  return (
    <div className={rowClass("setting-row", { disabled })} aria-busy={busy || undefined}>
      <RowText
        title={title}
        badge={badge}
        description={description}
        descriptionId={description ? descriptionId : undefined}
        busy={busy}
        busyLabel={busyLabel}
        saved={saved}
      />
      {/* A `.field` while invalid, for the field's red edge (§8.5). */}
      <span className={error ? "setting-row-control field" : "setting-row-control"}>
        {modelPicker ? <ModelPicker label={label ?? title} options={options} value={value}
          onChange={onChange} describedBy={describedBy} disabled={disabled} invalid={Boolean(error)} context={modelPicker} /> : <Select
          label={label ?? title}
          options={options}
          value={value}
          onChange={onChange}
          onPreview={onPreview}
          describedBy={describedBy}
          disabled={disabled}
          invalid={Boolean(error)}
          menuWidth={menuWidth ?? (options.some((option) => option.description) ? DESCRIBED_MENU_WIDTH_PX : undefined)}
          estimatedOptionHeight={estimatedOptionHeight}
        />}
        {error && <FieldError id={errorId}>{error}</FieldError>}
        {reason &&<small id={reasonId} className="setting-row-reason">{reason}</small>}
      </span>
      {saved !== undefined && <span className="sr-only" role="status">{rowStatus(title, saved)}</span>}
    </div>
  );
}

/**
 * A number (§8.3, §8.4): a 96px `.w-xs` field with its unit inside it ("30 s"). A long unit belongs
 * in the title or the description, which is why the field stays 96px.
 *
 * Named by the title and its unit. An invalid value is `aria-invalid` with a `FieldError` under the
 * field (§8.5), which the field points at while it shows. `errorPlacement="description"` puts it in
 * the description's place instead, for a row whose description is the field's helper ("A whole
 * number."), so the two never show at once. `value` is the field's text, so a person can clear it
 * while typing; the caller parses it.
 *
 * `readOnly` is a value the person can never change here, with the read-only treatment (§8.1).
 */
export function NumberRow({
  title,
  description,
  value,
  onChange,
  onBlur,
  unit,
  min,
  max,
  step,
  disabled,
  readOnly,
  placeholder,
  error,
  errorPlacement = "field",
  inputId,
  textEntry = false,
  badge,
  busy,
  busyLabel,
  saved,
}: InstantRowProps & {
  title: string;
  /** A short mark after the title, outside the title's name. */
  badge?: ReactNode;
  description?: ReactNode;
  value: string | number;
  onChange: (value: string) => void;
  onBlur?: () => void;
  /** A short unit drawn inside the field: "s", "min", "%". */
  unit?: string;
  min?: number;
  max?: number;
  step?: number;
  disabled?: boolean;
  readOnly?: boolean;
  /** What an empty field means ("No limit"), never a label substitute (§8.1). */
  placeholder?: string;
  /** One sentence that says what is wrong and how to fix it. */
  error?: string | null;
  /** Under the field, or in the description's place where the description is the field's helper. */
  errorPlacement?: "field" | "description";
  /** The field's id, for a link or a label elsewhere that has to reach it. */
  inputId?: string;
  /** A text field with a numeric keyboard instead of `type="number"`. A number input reports text it
   * cannot read, such as `1e`, as "", so a caller that gives "" a meaning (cleared, or the default)
   * uses this and validates the text itself: `onChange` then always receives exactly what is shown. */
  textEntry?: boolean;
}) {
  const id = useId();
  const titleId = `${id}-title`;
  const unitId = `${id}-unit`;
  const descriptionId = `${id}-desc`;
  const errorId = `${id}-error`;
  // An error in the description's place hides the description, so it alone describes the field.
  const describedBy = [
    error ? errorId : null,
    description && !(error && errorPlacement === "description") ? descriptionId : null,
  ].filter(Boolean).join(" ") || undefined;
  return (
    <div className={rowClass("setting-row setting-row-number", { disabled })} aria-busy={busy || undefined}>
      <RowText
        title={title}
        titleId={titleId}
        badge={badge}
        description={description}
        descriptionId={description ? descriptionId : undefined}
        busy={busy}
        busyLabel={busyLabel}
        saved={saved}
        failure={errorPlacement === "description" ? descriptionError(errorId, error) : undefined}
      />
      <span className="setting-row-control">
        <span className="field">
          <span className="input-affix w-xs">
            <input
              id={inputId ?? `${id}-input`}
              className={readOnly ? "is-read-only" : undefined}
              readOnly={readOnly}
              placeholder={placeholder}
              type={textEntry ? "text" : "number"}
              inputMode={textEntry && step !== undefined && !Number.isInteger(step) ? "decimal" : "numeric"}
              autoComplete={textEntry ? "off" : undefined}
              min={textEntry ? undefined : min}
              max={textEntry ? undefined : max}
              step={textEntry ? undefined : step}
              value={value}
              disabled={disabled}
              aria-labelledby={unit ? `${titleId} ${unitId}` : titleId}
              aria-describedby={describedBy}
              aria-invalid={error ? true : undefined}
              onChange={(event) => onChange(event.currentTarget.value)}
              onBlur={onBlur}
            />
            {unit && <span className="input-affix-text" id={unitId} ref={affixSuffixRef}>{unit}</span>}
          </span>
          {error && errorPlacement === "field" && <FieldError id={errorId}>{error}</FieldError>}
        </span>
      </span>
      {saved !== undefined && <span className="sr-only" role="status">{rowStatus(title, saved)}</span>}
    </div>
  );
}

/**
 * A read-only value in the control column: an address, a version, a count. `mono` for addresses,
 * versions and ids (§11.3). `copy` adds Copy, an `.icon-btn.sm` named "Copy <Title>", or `copyLabel`
 * where the title does not name the value ("Copy Address" for Connected To): `true` copies `value`
 * itself, a string copies that text instead. It confirms with its icon. `wrap` is for a value that is
 * only useful whole, an address: it breaks after `.`, `/` and `:` rather than being cut off (#3159).
 */
export function ValueRow({
  title,
  description,
  icon,
  value,
  mono,
  copy,
  copyLabel,
  wrap,
}: {
  title: string;
  description?: ReactNode;
  icon?: ReactNode;
  value: ReactNode;
  mono?: boolean;
  copy?: boolean | string;
  /** The Copy button's name, in Title Case. */
  copyLabel?: string;
  wrap?: boolean;
}) {
  const copyText = typeof copy === "string" ? copy : copy && typeof value === "string" ? value : undefined;
  return (
    <div className={rowClass("setting-row setting-row-value")}>
      <RowText title={title} icon={icon} description={description} />
      <span className="setting-row-control">
        <span
          className={`setting-row-value-text${mono ? " is-mono" : ""}${wrap ? " is-wrapping" : ""}`}
          title={typeof value === "string" ? value : undefined}
        >
          {wrap && typeof value === "string" ? withBreaks(value) : value}
        </span>
        {copyText !== undefined && (
          <CopyButton text={copyText} iconOnly className="icon-btn sm" ariaLabel={copyLabel ?? `Copy ${title}`} />
        )}
      </span>
    </div>
  );
}

/**
 * `value` in pieces that each end after a run of `.`, `/` and `:`, so `https://` stays whole. A line
 * breaks only between pieces, never at a hyphen inside one (`home-studio-01`).
 */
function withBreaks(value: string): ReactNode[] {
  // A match rather than a lookbehind split, written when the floor was Safari 16.2. The floor is now
  // 16.4 (#3213), which parses lookbehind, so either form is safe; this one is simply older syntax.
  return (value.match(/[^.:/]*[.:/]*/g) ?? []).filter(Boolean).map((part, index) => (
    <span key={index} className="setting-row-value-part">{part}</span>
  ));
}

/**
 * A row that states something rather than controlling it. No role, because there is nothing to
 * operate: a `switch` with `aria-checked="false"` says the setting is OFF, which is a different fact
 * from "not built yet". Its title is full contrast; the description is the dim line every row has.
 */
export function StaticRow({ title, description, icon }: { title: string; description?: ReactNode; icon?: ReactNode }) {
  return (
    <div className={rowClass("setting-row setting-row-static")}>
      <RowText title={title} icon={icon} description={description} />
    </div>
  );
}

/**
 * Goes somewhere: navigation only. The whole row is the button, with a trailing chevron and an
 * optional trailing word ("3 Policies"). It also opens a dialog (`hasPopup`) or discloses a region
 * (`expanded`, `controls`).
 */
export function LinkRow({
  title,
  description,
  icon,
  trailing,
  disabled,
  onClick,
  expanded,
  controls,
  buttonRef,
  id,
  badge,
  hasPopup,
  className,
}: {
  title: string;
  description?: ReactNode;
  icon?: ReactNode;
  /** A short word before the chevron: a count or the current value. */
  trailing?: string;
  disabled?: boolean;
  onClick?: () => void;
  expanded?: boolean;
  controls?: string;
  buttonRef?: Ref<HTMLButtonElement>;
  /** An id for links that scroll to this row. */
  id?: string;
  /** A short flag after the title, such as an effect label. */
  badge?: ReactNode;
  /** For a row that opens a dialog rather than a page. */
  hasPopup?: "dialog";
  className?: string;
}) {
  return (
    <button
      ref={buttonRef}
      id={id}
      type="button"
      disabled={disabled}
      aria-expanded={expanded}
      aria-controls={controls}
      aria-haspopup={hasPopup}
      className={rowClass("setting-row setting-row-link setting-row-trailing", { disabled, extra: className })}
      onClick={onClick}
    >
      <RowText title={title} icon={icon} badge={badge} description={description} />
      <span className="setting-row-control">
        {trailing && <span className="setting-row-link-word">{trailing}</span>}
        <span className="setting-row-chevron" aria-hidden="true"><ChevronRightIcon size={16} /></span>
      </span>
    </button>
  );
}

/**
 * One action for the setting, such as Edit…, as a button in the control column. The button is named
 * by its label and the row's title ("Edit… Claude Code"), so a list of rows does not read as a list
 * of identical buttons.
 */
export function ActionRow({
  title,
  description,
  icon,
  badge,
  actionLabel,
  actionIcon,
  actionId,
  onAction,
  disabled,
  hasPopup,
  buttonRef,
  pending,
}: {
  title: string;
  description?: ReactNode;
  icon?: ReactNode;
  badge?: ReactNode;
  /** Title Case, with an ellipsis when it opens a dialog: "Edit…". */
  actionLabel: string;
  /** A 14px icon before the label. Icons are `aria-hidden`, so the label alone names the button. */
  actionIcon?: ReactNode;
  /** A stable id for the button, for a caller that finds it again after it remounts. */
  actionId?: string;
  onAction: () => void;
  disabled?: boolean;
  hasPopup?: "dialog";
  buttonRef?: Ref<HTMLButtonElement>;
  pending?: { busy: boolean; progress: string };
}) {
  const id = useId();
  const buttonId = actionId ?? `${id}-action`;
  const buttonProps = {
    ref: buttonRef,
    id: buttonId,
    type: "button" as const,
    className: "btn",
    disabled,
    "aria-haspopup": hasPopup,
    "aria-labelledby": `${buttonId} ${id}-title`,
    "aria-describedby": description ? `${id}-desc` : undefined,
    onClick: onAction,
  };
  return (
    <div className={rowClass("setting-row setting-row-trailing", { disabled })}>
      <RowText
        title={title}
        titleId={`${id}-title`}
        icon={icon}
        badge={badge}
        description={description}
        descriptionId={description ? `${id}-desc` : undefined}
      />
      <span className="setting-row-control">
        {pending
          ? <BusyButton {...buttonProps} {...pending} icon={actionIcon}>{actionLabel}</BusyButton>
          : <button {...buttonProps}>{actionIcon}{actionLabel}</button>}
      </span>
    </div>
  );
}

/** A switch is named one way: by its label said again, or by visible text it points at. */
type SwitchName = { label: string; labelledBy?: never } | { labelledBy: string; label?: never };

export type SwitchProps = SwitchName & {
  checked: boolean;
  onChange: (checked: boolean) => void;
  describedBy?: string;
  disabled?: boolean;
  busy?: boolean;
  /** Replaces the standalone look; `SwitchRow` makes the whole row the switch. */
  className?: string;
  /** A settings row's text, drawn before the track (`SwitchRow`). Never "On" or "Off". */
  children?: ReactNode;
  switchRef?: Ref<HTMLButtonElement>;
};

/**
 * On/off (§8.4). A real track and knob, which is what role="switch" promises, and the app's only
 * switch: `SwitchRow` renders this with the row's text inside it, and a switch that sits in a row
 * beside other controls renders it alone.
 *
 * Standalone, it is named by `label` (the visible label it sits beside, said again) or by
 * `labelledBy`; it never shows "On" or "Off", because the knob's position is the state.
 *
 * `busy` is for a toggle whose backing request is in flight. Callers must keep passing the last
 * CONFIRMED value as `checked` — reporting the pending value instead announces aria-checked="false"
 * while the thing being switched off is still live, and a slow or failed request leaves that lie
 * on screen until it snaps back. A busy switch refuses presses and is `aria-disabled` rather than
 * `disabled`, as a busy button is (§3.1): `disabled` would drop the focus it was pressed with, or
 * refuse the focus a failed row's Try Again hands it (#3190).
 */
export function Switch({ checked, onChange, label, labelledBy, describedBy, disabled, busy, className, children, switchRef }: SwitchProps) {
  return (
    <button
      ref={switchRef}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      aria-busy={busy || undefined}
      aria-disabled={(busy && !disabled) || undefined}
      disabled={disabled}
      className={`ui-switch-control ${className ?? "ui-switch-standalone"}${busy ? " is-busy" : ""}${disabled ? " is-disabled" : ""}`}
      onClick={() => { if (!busy) onChange(!checked); }}
    >
      {children}
      <span className="ui-switch" aria-hidden="true" />
    </button>
  );
}

/** A change that did not save: one sentence for the row, and the action that repeats the change. */
export interface RowFailure {
  message: string;
  /** The server's own words: announced with the sentence and shown as its tooltip. */
  detail?: string;
  onRetry: () => void;
}

/**
 * An on/off setting: the whole row is the switch, its track at the control column's right edge.
 *
 * `saved` shows the quiet "Saved" check before the track (§8.6); the caller turns it on when the
 * change is confirmed and off `SAVED_MS` later. It is announced through a polite region beside the
 * row, because text inside the switch would become part of its name.
 *
 * `failure` is for a row whose change can fail (§8.5, #2158): pass `null` until one does. The
 * sentence then takes the description's place with **Try Again** after it, and the switch keeps the
 * confirmed value. A button cannot hold another button, so while the failure shows the row is a
 * plain row around a standalone switch in the same column. Focus the change of shape drops is
 * handed to the switch, which holds it while Try Again's retry saves because a busy switch stays
 * focusable; focus that has moved elsewhere is left alone.
 *
 * A row with either is wrapped in `.setting-row-frame` with its status region, so a group's surface
 * sees one child per setting.
 *
 * `disabledReason` says why a disabled switch cannot be changed: a line of its own under the
 * description, which the switch is described by as well (§11.3).
 */
export function SwitchRow({
  title,
  badge,
  icon,
  description,
  checked,
  disabled,
  disabledReason,
  busy,
  busyLabel,
  saved,
  failure,
  anchorId,
  onClick,
}: InstantRowProps & {
  title: string;
  description?: ReactNode;
  icon?: ReactNode;
  disabled?: boolean;
  disabledReason?: string;
  onClick?: () => void;
  checked: boolean;
  /** A short flag after the title, such as "Custom". */
  badge?: ReactNode;
  failure?: RowFailure | null;
  /** An id for links that scroll to this row. Only for a row that passes `saved` or `failure`. */
  anchorId?: string;
}) {
  // Named by its title and described by its sentence, so the name is the setting's and nothing more.
  const id = useId();
  const switchRef = useRef<HTMLButtonElement>(null);
  /** Whether focus was last inside this row. A removed element takes focus with it silently. */
  const focusInside = useRef(false);
  const failed = Boolean(failure);
  const reason = disabled && disabledReason ? disabledReason : undefined;
  useLayoutEffect(() => {
    if (!focusInside.current) return;
    const active = document.activeElement;
    if (active === null || active === document.body || !active.isConnected) switchRef.current?.focus();
  }, [failed, busy]);
  const text = (
    <RowText
      title={title}
      titleId={`${id}-title`}
      icon={icon}
      badge={badge}
      description={description}
      descriptionId={`${id}-desc`}
      busy={busy && !failed}
      busyLabel={busyLabel}
      failure={failure === undefined ? undefined : failure && <FailureSentence id={`${id}-failure`} failure={failure} />}
      reason={reason}
      reasonId={`${id}-reason`}
    />
  );
  // While busy the visible sentence is the busy line, and that is what the switch is described by.
  const sentenceId = failed ? `${id}-failure`
    : busy && (busyLabel !== undefined || !description) ? `${id}-desc-busy`
    : description ? `${id}-desc` : undefined;
  const control = {
    switchRef,
    labelledBy: `${id}-title`,
    describedBy: [sentenceId, reason ? `${id}-reason` : null].filter(Boolean).join(" ") || undefined,
    checked,
    disabled,
    busy,
    onChange: () => onClick?.(),
  };
  const row = failed ? (
    <div className={rowClass("setting-row setting-row-switch setting-row-trailing", { failed: true })}>
      {text}
      <Switch {...control} />
    </div>
  ) : (
    <Switch {...control} className={rowClass("setting-row setting-row-switch setting-row-trailing")}>
      {text}
      {saved && <SavedCheck />}
    </Switch>
  );
  if (saved === undefined && failure === undefined) return row;
  return (
    <div
      className="setting-row-frame"
      id={anchorId}
      onFocus={() => { focusInside.current = true; }}
      onBlur={(event) => {
        // A removed element blurs with no next target: that is the drop this row repairs.
        if (event.relatedTarget !== null && !event.currentTarget.contains(event.relatedTarget)) focusInside.current = false;
      }}
    >
      {row}
      <span className="sr-only" role="status">{rowStatus(title, saved, failure)}</span>
    </div>
  );
}

/**
 * A group of settings (§5.1, §8.2), for Settings and any other screen: a dialog, a detail pane.
 *
 * - The head: a title in `--type-section`, written in Title Case (never `text-transform`); an
 *   optional scope label as §11.3 meta ("This Device", "Your Account", "This Window", "This
 *   Machine"); and at most one head action. A Settings section with one group leaves out its title:
 *   the section's own heading already names it (#3019).
 * - An optional one-sentence description (`intro`).
 * - One `.surface` holding the rows, hairlines between them. It is the size container for the 560px
 *   rule, so the rows answer to the group's width rather than the viewport's.
 * - An optional foot line, or a disclosure (§5.5) holding what the rows leave out.
 *
 * `failure` is for an instant save that is not a switch (a switch fails in place): a compact danger
 * notice above the surface, with Retry. `notice` is any other notice about the whole group, in the
 * same place: a capability the group's settings are waiting for, or a list that could not be read.
 * With no `children` there is no surface: the group is its head and that notice (#3024).
 */
export function SettingsGroup({
  title,
  icon,
  scope,
  action,
  intro,
  foot,
  notice,
  failure,
  className,
  headingRef,
  children,
}: {
  title?: string;
  /** Decorative 16px icon before the group title (for example, a provider mark). */
  icon?: ReactNode;
  /** For a caller that moves focus to the group: the title becomes a programmatic focus target. */
  headingRef?: Ref<HTMLHeadingElement>;
  /** Who or what the group's settings apply to, in Title Case. */
  scope?: string;
  /** One `.btn.sm` (or `.btn.sm.ghost`) for the whole group, such as Reset to Default. */
  action?: ReactNode;
  /** One sentence in sentence case, between the head and the surface. */
  intro?: ReactNode;
  /** One line under the surface, or a disclosure with the rest of what the group needs to say. */
  foot?: ReactNode;
  /** A `Notice` (§13.2) about the whole group, between the description and the surface. */
  notice?: ReactNode;
  failure?: RowFailure | null;
  className?: string;
  children?: ReactNode;
}) {
  const id = useId();
  const titleId = `${id}-title`;
  return (
    <section className={`settings-group${className ? ` ${className}` : ""}`} aria-labelledby={title ? titleId : undefined}>
      {(title || scope || action) && (
        <div className="settings-group-head">
          {title && (
            <h3 ref={headingRef} className="settings-group-title" id={titleId} tabIndex={headingRef ? -1 : undefined}>
              {icon && <span className="settings-group-icon" aria-hidden="true">{icon}</span>}
              {title}
            </h3>
          )}
          {scope && <span className="settings-group-scope">{scope}</span>}
          {action && <span className="settings-group-action">{action}</span>}
        </div>
      )}
      {intro && <p className="settings-group-desc">{intro}</p>}
      {notice}
      {failure && (
        <Notice
          tone="danger"
          compact
          role="alert"
          actions={<button type="button" className="btn sm" onClick={failure.onRetry}>Retry</button>}
        >
          <span title={failure.detail}>{failure.message}</span>
        </Notice>
      )}
      {children != null && children !== false && <div className="settings-group-surface surface">{children}</div>}
      {/* A block, not a paragraph, so the foot can be a disclosure (§5.5) as well as a line. */}
      {foot && <div className="settings-group-foot">{foot}</div>}
    </section>
  );
}
