import * as React from "react";
import { cn } from "@/lib/utils";

/**
 * Data tables.
 *
 * The app had one <table>, written by hand, and every other list of records
 * (registrations, tickets, members, reports) was a pile of divs that did not
 * line up, did not scroll on a phone, and gave a screen reader no row or
 * column structure at all.
 *
 * Three rules are baked in rather than left to each caller:
 *   • the table scrolls horizontally inside a bordered card — a wide table on
 *     a 360px screen must not push the page sideways;
 *   • the header row is a real <thead> with <th scope="col">, so assistive
 *     technology can announce "Status, column 3 of 7";
 *   • numbers and dates use `tabular-nums` where the caller asks for it
 *     (className="tabular-nums" on the cell), so columns of figures line up.
 */
const Table = React.forwardRef<HTMLTableElement, React.HTMLAttributes<HTMLTableElement>>(
  ({ className, ...props }, ref) => (
    <div className="relative w-full overflow-x-auto rounded-[12px] border border-border bg-card">
      <table ref={ref} className={cn("w-full caption-bottom border-collapse text-[13px]", className)} {...props} />
    </div>
  )
);
Table.displayName = "Table";

const TableHeader = React.forwardRef<HTMLTableSectionElement, React.HTMLAttributes<HTMLTableSectionElement>>(
  ({ className, ...props }, ref) => (
    <thead ref={ref} className={cn("bg-muted/60 [&_tr]:border-b [&_tr]:border-border", className)} {...props} />
  )
);
TableHeader.displayName = "TableHeader";

const TableBody = React.forwardRef<HTMLTableSectionElement, React.HTMLAttributes<HTMLTableSectionElement>>(
  ({ className, ...props }, ref) => <tbody ref={ref} className={cn("[&_tr:last-child]:border-0", className)} {...props} />
);
TableBody.displayName = "TableBody";

const TableRow = React.forwardRef<HTMLTableRowElement, React.HTMLAttributes<HTMLTableRowElement>>(
  ({ className, ...props }, ref) => (
    <tr
      ref={ref}
      className={cn("border-b border-border transition-colors hover:bg-muted/40 data-[state=selected]:bg-muted", className)}
      {...props}
    />
  )
);
TableRow.displayName = "TableRow";

const TableHead = React.forwardRef<HTMLTableCellElement, React.ThHTMLAttributes<HTMLTableCellElement>>(
  ({ className, scope = "col", ...props }, ref) => (
    <th
      ref={ref}
      scope={scope}
      className={cn(
        "h-10 whitespace-nowrap px-3 text-left align-middle text-[11px] font-semibold uppercase tracking-[0.04em] text-muted-foreground",
        className
      )}
      {...props}
    />
  )
);
TableHead.displayName = "TableHead";

const TableCell = React.forwardRef<HTMLTableCellElement, React.TdHTMLAttributes<HTMLTableCellElement>>(
  ({ className, ...props }, ref) => (
    <td ref={ref} className={cn("px-3 py-2.5 align-middle text-[13px] text-foreground", className)} {...props} />
  )
);
TableCell.displayName = "TableCell";

const TableCaption = React.forwardRef<HTMLTableCaptionElement, React.HTMLAttributes<HTMLTableCaptionElement>>(
  ({ className, ...props }, ref) => (
    <caption ref={ref} className={cn("mt-2 text-[12px] text-muted-foreground", className)} {...props} />
  )
);
TableCaption.displayName = "TableCaption";

/**
 * The row a table shows when it has no records.
 *
 * A table with nothing in it used to render as an empty bordered box, which
 * reads as "still loading" or "broken". This says what is missing, in the
 * table's own structure, so the column count does not collapse.
 */
function TableEmpty({ colSpan, children }: { colSpan: number; children: React.ReactNode }) {
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell colSpan={colSpan} className="px-4 py-10 text-center text-[13px] text-muted-foreground">
        {children}
      </TableCell>
    </TableRow>
  );
}

export { Table, TableHeader, TableBody, TableRow, TableHead, TableCell, TableCaption, TableEmpty };
