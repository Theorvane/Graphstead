import React from "react";
import * as Menu from "@radix-ui/react-dropdown-menu";
import type { PropertyOptionColor } from "../../contracts/properties";

export type SelectOptionMenuItem = {
  value: string;
  color?: PropertyOptionColor;
  label?: string;
};

/**
 * One design-system option menu shared by document properties, collection
 * cells, filter values and option color pickers. The trigger stays a compact
 * colored pill; the menu renders the same pill vocabulary plus a checkmark.
 */
export function SelectOptionMenu({
  label,
  value,
  options,
  onChange,
  disabled = false,
  clearLabel,
  allowClear = true,
  placeholder = "—",
  invalid = false,
  describedBy,
  swatches = false,
  wrapperClassName,
  triggerClassName,
  plain = false,
}: {
  label: string;
  value: string;
  options: readonly SelectOptionMenuItem[];
  onChange: (value: string) => void;
  disabled?: boolean;
  clearLabel?: string;
  allowClear?: boolean;
  placeholder?: string;
  invalid?: boolean;
  describedBy?: string;
  swatches?: boolean;
  wrapperClassName?: string;
  triggerClassName?: string;
  plain?: boolean;
}) {
  const known = options.find((option) => option.value === value);
  const hasValue = value !== "";
  const color: PropertyOptionColor = known?.color ?? "gray";
  const display = hasValue ? (known?.label ?? value) : placeholder;
  const items: SelectOptionMenuItem[] = [...options];
  if (hasValue && !known) items.push({ value, color: "gray", label: value });
  const triggerClasses = (
    plain
      ? ["col-option-trigger", "col-option-trigger-plain", triggerClassName ?? ""]
      : [
          "property-option",
          "col-option-trigger",
          `color-${color}`,
          swatches ? "col-option-trigger-swatch" : "",
          triggerClassName ?? "",
        ]
  )
    .filter(Boolean)
    .join(" ");

  const menu = (
    <Menu.Root>
      <Menu.Trigger asChild>
        <button
          type="button"
          className={triggerClasses}
          aria-label={label}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          disabled={disabled}
        >
          {swatches && <span className="option-menu-dot" aria-hidden="true" />}
          <span className={"option-menu-value" + (hasValue ? "" : " option-menu-empty")}>
            {display}
          </span>
          <span className="option-menu-caret" aria-hidden="true">
            ▾
          </span>
        </button>
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content
          className="pop col-option-menu"
          align="start"
          sideOffset={4}
          collisionPadding={8}
          avoidCollisions
        >
          {allowClear && hasValue && (
            <Menu.Item
              className="it col-option-menu-item col-option-menu-clear"
              textValue={clearLabel ?? "—"}
              onSelect={() => {
                if (value !== "") onChange("");
              }}
            >
              <span className="col-option-menu-clear-label">
                <span className="option-menu-dash" aria-hidden="true">
                  —
                </span>
                {clearLabel && <span>{clearLabel}</span>}
              </span>
              <span className="option-menu-check" aria-hidden="true" />
            </Menu.Item>
          )}
          <Menu.RadioGroup
            value={value}
            onValueChange={(next) => {
              if (next !== value) onChange(next);
            }}
          >
            {items.map((option) => {
              const optionColor: PropertyOptionColor = option.color ?? "gray";
              const text = option.label ?? option.value;
              return (
                <Menu.RadioItem
                  key={option.value}
                  className="it col-option-menu-item"
                  value={option.value}
                  textValue={text}
                >
                  {plain ? (
                    <span className="option-menu-plain-label">{text}</span>
                  ) : (
                    <span className={`property-option color-${optionColor}`}>
                      {swatches && <span className="option-menu-dot" aria-hidden="true" />}
                      <span className="option-menu-label">{text}</span>
                    </span>
                  )}
                  <span className="option-menu-check" aria-hidden="true">
                    <Menu.ItemIndicator>✓</Menu.ItemIndicator>
                  </span>
                </Menu.RadioItem>
              );
            })}
          </Menu.RadioGroup>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );

  return wrapperClassName ? <span className={wrapperClassName}>{menu}</span> : menu;
}
