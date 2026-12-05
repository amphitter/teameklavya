import * as React from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";

export interface SelectProps extends React.SelectHTMLAttributes<HTMLSelectElement> {}

/**
 * A styled native <select>.
 *
 * Native, on purpose. A phone gets the OS picker — the one control people can
 * already operate with one thumb — a keyboard gets arrow keys and type-ahead
 * for free, and a screen reader gets a real combobox. A div-and-ul
 * reimplementation gets none of those right without a lot of code.
 *
 * What was missing was not a widget but consistency: fifteen hand-rolled
 * <select> elements across the app each had their own border, radius, height
 * and focus treatment. This is that styling, written once, matching Input.
 */
const Select = React.forwardRef<HTMLSelectElement, SelectProps>(({ className, children, ...props }, ref) => (
  <div className="relative w-full">
    <select
      ref={ref}
      className={cn(
        "h-12 w-full appearance-none rounded-[12px] border border-[#E4E9F4] bg-white pl-4 pr-10 text-[15px] leading-6 text-[#0B1235]",
        "ring-offset-background transition-colors",
        "focus-visible:border-[#2563FF] focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-[rgba(37,99,255,0.12)]",
        "disabled:cursor-not-allowed disabled:opacity-60",
        "dark:border-[#262626] dark:bg-black dark:text-[#ededed]",
        "dark:focus-visible:border-[#3b82f6] dark:focus-visible:ring-[rgba(59,130,246,0.2)]",
        className
      )}
      {...props}
    >
      {children}
    </select>
    <ChevronDown
      aria-hidden="true"
      className="pointer-events-none absolute right-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#64709A] dark:text-[#a1a1aa]"
    />
  </div>
));
Select.displayName = "Select";

export { Select };
