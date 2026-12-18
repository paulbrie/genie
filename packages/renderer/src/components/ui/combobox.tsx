"use client";

import { useMemo, useState } from "react";
import { Check, ChevronsUpDown } from "lucide-react";
import { cn } from "@/lib/utils";
import { filterComboboxOptions, sortComboboxOptions, type ComboboxOption } from "@/lib/combobox-options";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "./command";

export type { ComboboxOption };

// shadcn's Combobox (Popover + Command): a trigger button that opens a search
// box over a list sorted by name. ↑/↓ move, Enter picks, Esc closes and gives
// focus back to the trigger. cmdk's own fuzzy filter is off: the list is
// filtered by a plain case-insensitive match on the name, which the second line
// (`detail`) can narrow (lib/combobox-options.ts), so what shows is predictable.
export function Combobox({
  options,
  value,
  onChange,
  placeholder = "Select…",
  searchPlaceholder = "Search…",
  searchLabel = "Search",
  emptyText = "No results found.",
  disabled = false,
  defaultOpen = false,
  autoFocus = false,
  id,
  className,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
}: {
  options: readonly ComboboxOption[];
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  /** Accessible name of the search box (not shown). */
  searchLabel?: string;
  emptyText?: string;
  disabled?: boolean;
  /** Open on mount, e.g. right after an "Add…" button revealed the picker. */
  defaultOpen?: boolean;
  /** Focus the trigger on mount (without opening it). */
  autoFocus?: boolean;
  id?: string;
  className?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [query, setQuery] = useState("");

  const sorted = useMemo(() => sortComboboxOptions(options), [options]);
  const shown = useMemo(() => filterComboboxOptions(sorted, query), [sorted, query]);
  const selected = value ? options.find((o) => o.value === value) : undefined;

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) setQuery("");
  };

  return (
    <Popover open={open && !disabled} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          id={id}
          role="combobox"
          aria-expanded={open && !disabled}
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          disabled={disabled}
          autoFocus={autoFocus}
          className={cn(
            "flex w-full min-w-0 items-center justify-between gap-1.5 rounded-md border border-surface1 bg-surface0 px-2.5 py-1.5 text-left text-md outline-none transition-colors",
            "hover:border-overlay0 focus-visible:border-blue data-[state=open]:border-blue",
            "cursor-pointer disabled:pointer-events-none disabled:opacity-50",
            className,
          )}
        >
          <span className={cn("truncate", selected ? "text-text" : "text-overlay0")}>
            {selected?.label ?? placeholder}
          </span>
          <ChevronsUpDown size={14} className="shrink-0 text-overlay0" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-[var(--radix-popover-trigger-width)] min-w-[min(260px,calc(100vw-16px))] max-w-[calc(100vw-16px)] p-0"
        // Keep Esc local: it closes this list, not a drawer or modal around it.
        onEscapeKeyDown={(e) => e.stopPropagation()}
      >
        <Command shouldFilter={false} label={searchLabel} defaultValue={value || undefined}>
          <CommandInput value={query} onValueChange={setQuery} placeholder={searchPlaceholder} />
          <CommandList className="max-h-[min(300px,calc(var(--radix-popover-content-available-height,340px)-44px))]">
            <CommandEmpty>{emptyText}</CommandEmpty>
            {shown.length > 0 && (
              <CommandGroup>
                {shown.map((o) => (
                  <CommandItem
                    key={o.value}
                    value={o.value}
                    onSelect={() => {
                      onChange(o.value);
                      handleOpenChange(false);
                    }}
                  >
                    {value && (
                      <Check
                        size={14}
                        aria-hidden="true"
                        className={cn("shrink-0", o.value === value ? "text-blue" : "invisible")}
                      />
                    )}
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate">{o.label}</span>
                      {o.detail && <span className="truncate text-xs text-overlay0">{o.detail}</span>}
                    </span>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
