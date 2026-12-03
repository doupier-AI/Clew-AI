export interface SwitchProps {
  id?: string;
  checked: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
  onChange: (checked: boolean) => void;
}

export function Switch({
  id,
  checked,
  disabled = false,
  ariaLabel,
  ariaLabelledBy,
  ariaDescribedBy,
  onChange,
}: SwitchProps) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      aria-describedby={ariaDescribedBy}
      disabled={disabled}
      className={`clew-ui-switch${checked ? " is-checked" : ""}`}
      onClick={() => {
        if (!disabled) onChange(!checked);
      }}
    >
      <span className="clew-ui-switch__thumb" aria-hidden="true" />
    </button>
  );
}
