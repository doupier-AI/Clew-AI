import { forwardRef, type ButtonHTMLAttributes } from "react";
import { Icon, type IconName } from "./Icon";

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  icon: IconName;
  "aria-label": string;
  size?: "sm" | "md" | "lg";
  variant?: "ghost" | "surface" | "danger";
  iconSize?: number;
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { icon, size = "md", variant = "ghost", iconSize, className, type = "button", title, ...rest },
  ref,
) {
  const computedIconSize = iconSize ?? (size === "sm" ? 14 : 16);
  const classes = [
    "clew-ui-icon-btn",
    `clew-ui-icon-btn--${size}`,
    `clew-ui-icon-btn--${variant}`,
    className,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <button
      ref={ref}
      type={type}
      className={classes}
      title={title ?? rest["aria-label"]}
      {...rest}
    >
      <Icon name={icon} size={computedIconSize} />
    </button>
  );
});
