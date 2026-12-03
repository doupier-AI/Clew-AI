export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  disabled?: boolean;
}

export interface SegmentedControlProps<T extends string> {
  value: T;
  options: ReadonlyArray<SegmentedOption<T>>;
  ariaLabel: string;
  size?: "sm" | "md";
  disabled?: boolean;
  className?: string;
  onChange: (value: T) => void;
}

/**
 * ≤3 选项的分段切换控件（用于风格、详略、搜索策略、图谱颜色模式、已归档/回收站切换）。
 */
export function SegmentedControl<T extends string>({
  value,
  options,
  ariaLabel,
  size = "md",
  disabled = false,
  className,
  onChange,
}: SegmentedControlProps<T>) {
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className={["clew-ui-segmented", `clew-ui-segmented--${size}`, className].filter(Boolean).join(" ")}
    >
      {options.map((option) => {
        const checked = option.value === value;
        const isDisabled = disabled || option.disabled;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={checked}
            disabled={isDisabled}
            className={`clew-ui-segmented__item${checked ? " is-active" : ""}`}
            onClick={() => {
              if (!isDisabled && option.value !== value) onChange(option.value);
            }}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
