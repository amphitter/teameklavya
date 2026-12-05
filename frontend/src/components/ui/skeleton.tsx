import { cn } from "@/lib/utils";

/**
 * The one loading placeholder. Every surface — the states kit, the message
 * list, the story rail — draws its placeholders through this, so they all
 * shimmer the same way and all stop moving under `prefers-reduced-motion`
 * (handled once, in globals.css).
 *
 * It is a plain div: give it the shape with `className` and it takes the
 * element's box, which is what keeps a placeholder the same size as the thing
 * that replaces it.
 */
function Skeleton({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("shimmer rounded-[10px] bg-muted", className)} {...props} />;
}

export { Skeleton };
