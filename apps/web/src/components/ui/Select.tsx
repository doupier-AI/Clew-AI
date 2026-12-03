import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Icon } from "./Icon";

export interface SelectOption {
  value: string;
  label: string;
  group?: string;
  disabled?: boolean;
}

export interface SelectProps {
  id?: string;
  value: string;
  options: readonly SelectOption[];
  placeholder?: string;
  disabled?: boolean;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
  className?: string;
  onChange: (value: string) => void;
}

/**
 * 全站统一自定义下拉控件（替代原生 <select>）：
 * 支持分组、键盘上下/Home/End/首字母跳转、Escape 收起不穿透外层弹窗、视口底部自动向上翻转。
 */
export function Select({
  id,
  value,
  options,
  placeholder = "请选择",
  disabled = false,
  ariaLabel,
  ariaLabelledBy,
  ariaDescribedBy,
  className,
  onChange,
}: SelectProps) {
  const autoId = useId();
  const triggerId = id ?? `${autoId}-trigger`;
  const listboxId = `${autoId}-listbox`;
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const [open, setOpen] = useState(false);
  const [flipUp, setFlipUp] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);

  const selectedOption = useMemo(
    () => options.find((opt) => opt.value === value),
    [options, value],
  );

  const groupedEntries = useMemo(() => {
    const groups: Array<{ group?: string; items: Array<{ option: SelectOption; index: number }> }> = [];
    const groupMap = new Map<string | undefined, number>();
    options.forEach((option, index) => {
      let slot = groupMap.get(option.group);
      if (slot === undefined) {
        slot = groups.length;
        groupMap.set(option.group, slot);
        groups.push({ group: option.group, items: [] });
      }
      groups[slot]!.items.push({ option, index });
    });
    return groups;
  }, [options]);

  const firstEnabledIndex = (from = 0, step: 1 | -1 = 1) => {
    if (!options.length) return -1;
    let idx = from;
    for (let i = 0; i < options.length; i += 1) {
      const candidate = options[idx];
      if (candidate && !candidate.disabled) return idx;
      idx = (idx + step + options.length) % options.length;
    }
    return -1;
  };

  const openMenu = (preferredIndex?: number) => {
    if (disabled || !options.length) return;
    if (triggerRef.current) {
      const rect = triggerRef.current.getBoundingClientRect();
      const spaceBelow = window.innerHeight - rect.bottom;
      setFlipUp(spaceBelow < 248 && rect.top > spaceBelow);
    }
    const currentIdx = options.findIndex((opt) => opt.value === value && !opt.disabled);
    const nextIdx =
      preferredIndex !== undefined && preferredIndex >= 0
        ? preferredIndex
        : currentIdx >= 0
          ? currentIdx
          : firstEnabledIndex(0, 1);
    setActiveIndex(nextIdx);
    setOpen(true);
  };

  const closeMenu = (restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      requestAnimationFrame(() => triggerRef.current?.focus());
    }
  };

  const commit = (option: SelectOption) => {
    if (option.disabled) return;
    onChange(option.value);
    closeMenu(true);
  };

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onEscape, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onEscape, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const activeEl = listRef.current?.querySelector<HTMLElement>(`[data-option-index="${activeIndex}"]`);
    if (activeEl && typeof activeEl.scrollIntoView === "function") {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex, open]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (event.key === "Escape") {
      if (open) {
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
      }
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!open) {
        openMenu();
      } else {
        setActiveIndex((curr) => firstEnabledIndex((curr + 1 + options.length) % options.length, 1));
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        openMenu();
      } else {
        setActiveIndex((curr) => firstEnabledIndex((curr - 1 + options.length) % options.length, -1));
      }
      return;
    }
    if (event.key === "Home" && open) {
      event.preventDefault();
      setActiveIndex(firstEnabledIndex(0, 1));
      return;
    }
    if (event.key === "End" && open) {
      event.preventDefault();
      setActiveIndex(firstEnabledIndex(options.length - 1, -1));
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (!open) {
        openMenu();
      } else if (activeIndex >= 0 && options[activeIndex]) {
        commit(options[activeIndex]!);
      }
      return;
    }
    if (event.key === "Tab" && open) {
      setOpen(false);
      return;
    }
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const needle = event.key.toLocaleLowerCase();
      const start = open && activeIndex >= 0 ? (activeIndex + 1) % options.length : 0;
      for (let i = 0; i < options.length; i += 1) {
        const idx = (start + i) % options.length;
        const opt = options[idx]!;
        if (!opt.disabled && opt.label.toLocaleLowerCase().startsWith(needle)) {
          if (open) setActiveIndex(idx);
          else onChange(opt.value);
          break;
        }
      }
    }
  };

  return (
    <div
      ref={containerRef}
      className={["clew-ui-select", open ? "is-open" : "", className].filter(Boolean).join(" ")}
    >
      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        role="combobox"
        className="clew-ui-select__trigger"
        disabled={disabled}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={open && activeIndex >= 0 ? `${listboxId}-opt-${activeIndex}` : undefined}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        onClick={() => (open ? closeMenu(false) : openMenu())}
        onKeyDown={handleKeyDown}
      >
        <span className={selectedOption && selectedOption.value !== "" ? "clew-ui-select__value" : "clew-ui-select__placeholder"}>
          {selectedOption ? selectedOption.label : placeholder}
        </span>
        <Icon name="chevron-down" size={14} className="clew-ui-select__chevron" />
      </button>

      {open ? (
        <div
          ref={listRef}
          id={listboxId}
          role="listbox"
          className={`clew-ui-select__menu${flipUp ? " is-up" : ""}`}
          aria-label={ariaLabel}
        >
          {groupedEntries.map((entry, gIndex) => (
            <div key={entry.group ?? `g-${gIndex}`} className="clew-ui-select__group" role={entry.group ? "group" : undefined} aria-label={entry.group}>
              {entry.group ? <div className="clew-ui-select__group-label">{entry.group}</div> : null}
              {entry.items.map(({ option, index }) => {
                const isSelected = option.value === value;
                const isActive = index === activeIndex;
                return (
                  <div
                    key={option.value}
                    id={`${listboxId}-opt-${index}`}
                    data-option-index={index}
                    role="option"
                    aria-selected={isSelected}
                    aria-disabled={option.disabled || undefined}
                    className={[
                      "clew-ui-select__option",
                      isSelected ? "is-selected" : "",
                      isActive ? "is-active" : "",
                      option.disabled ? "is-disabled" : "",
                    ]
                      .filter(Boolean)
                      .join(" ")}
                    onMouseEnter={() => {
                      if (!option.disabled) setActiveIndex(index);
                    }}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      commit(option);
                    }}
                  >
                    <span className="clew-ui-select__option-label">{option.label}</span>
                    {isSelected ? <Icon name="check" size={14} className="clew-ui-select__check" /> : null}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
