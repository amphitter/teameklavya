import * as React from "react";
import { cn } from "@/lib/utils";

export interface TextareaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {}

/**
 * The multi-line Input.
 *
 * Twenty-four files hand-roll a <textarea>, and they disagree about
 * everything a text box needs to agree about: border colour, radius, font
 * size (some inherit the 16px body, some set 13px), and — the one that
 * matters on a phone — whether the font is at least 16px, because iOS Safari
 * zooms the page when a focused field is smaller. This matches Input and
 * keeps the text at 16px on small screens.
 */
const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(({ className, rows = 4, ...props }, ref) => (
  <textarea
    ref={ref}
    rows={rows}
    className={cn(
      "flex w-full rounded-[12px] border border-[#E4E9F4] bg-white px-4 py-3 text-[16px] leading-6 text-[#0B1235] sm:text-[15px]",
      "ring-offset-background placeholder:text-[#64709A]",
      "focus-visible:border-[#2563FF] focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-[rgba(37,99,255,0.12)]",
      "disabled:cursor-not-allowed disabled:opacity-60",
      "dark:border-[#262626] dark:bg-black dark:text-[#ededed] dark:placeholder:text-[#a1a1aa]",
      "dark:focus-visible:border-[#3b82f6] dark:focus-visible:ring-[rgba(59,130,246,0.2)]",
      className
    )}
    {...props}
  />
));
Textarea.displayName = "Textarea";

export { Textarea };
