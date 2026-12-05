"use client";

import * as React from "react";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { cn } from "@/lib/utils";

/**
 * Tooltips.
 *
 * A title attribute is not a tooltip: it is invisible on touch devices, it
 * does not appear on keyboard focus, and it cannot be styled. This is the
 * Radix tooltip — it opens on hover AND on focus, closes on Escape, and is
 * wired to the trigger with aria-describedby.
 *
 * Use it only for supplementary text. Anything a user needs to complete a
 * task belongs on the page, not behind a hover: a phone has no hover.
 *
 * `Tooltip` carries its own provider, so callers do not have to remember to
 * mount one at the root.
 */
const TooltipProvider = TooltipPrimitive.Provider;

const Tooltip = ({ children, ...props }: React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Root>) => (
  <TooltipPrimitive.Provider delayDuration={200} skipDelayDuration={300}>
    <TooltipPrimitive.Root {...props}>{children}</TooltipPrimitive.Root>
  </TooltipPrimitive.Provider>
);

const TooltipTrigger = TooltipPrimitive.Trigger;

const TooltipContent = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content>
>(({ className, sideOffset = 6, ...props }, ref) => (
  <TooltipPrimitive.Portal>
    <TooltipPrimitive.Content
      ref={ref}
      sideOffset={sideOffset}
      className={cn(
        "z-50 max-w-[260px] rounded-[8px] bg-[#0B1235] px-2.5 py-1.5 text-[12px] leading-4 text-white shadow-float",
        "animate-in fade-in-0 zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0",
        "dark:bg-[#ededed] dark:text-black",
        className
      )}
      {...props}
    />
  </TooltipPrimitive.Portal>
));
TooltipContent.displayName = TooltipPrimitive.Content.displayName;

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider };
