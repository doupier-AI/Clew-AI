import { forwardRef, type InputHTMLAttributes } from "react";

export type InputSize = "sm" | "md";

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "size"> {
  size?: InputSize;
  mono?: boolean;
}

/** 全站统一单行输入框原语（纸墨视觉令牌）。 */
export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { size = "md", mono = false, className, ...rest },
  ref,
) {
  return (
    <input
      ref={ref}
      className={[
        "clew-ui-input",
        size === "sm" ? "clew-ui-input--sm" : undefined,
        mono ? "clew-ui-input--mono" : undefined,
        className,
      ].filter(Boolean).join(" ")}
      {...rest}
    />
  );
});
