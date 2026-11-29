"use client";

import { Button } from "../components/button";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "../components/sheet";

import { Specimen, SpecimenGroup } from "./specimen";

const ERRORS = [
  ["TimeoutError: Stripe webhook handler exceeded 10000 ms", "74"],
  ["stripe.error.APIConnectionError: Request to api.stripe.com timed out", "8"],
  ["redis.exceptions.ConnectionError: Too many connections", "31"],
  ["TimeoutError: checkout handler exceeded 30000 ms", "7"],
] as const;

/** The bottom sheet the phone's menus and dialogs open in. */
export function SheetSpecimens() {
  return (
    <SpecimenGroup
      title="Bottom sheet"
      note="Below 768 a menu opens as an action sheet and a dialog as a bottom sheet (Menu and popover, Dialog). Drag the grabber or the header down to close one, or use the close button, Escape or the scrim. A sheet sits above the keyboard."
    >
      <Specimen caption="Details, its body scrolling">
        <Sheet>
          <SheetTrigger asChild>
            <Button variant="secondary">Open Details</Button>
          </SheetTrigger>
          <SheetContent side="bottom">
            <SheetHeader>
              <SheetTitle>Details</SheetTitle>
            </SheetHeader>
            <SheetBody>
              <SheetDescription>
                Stripe webhooks time out after 10 s and get retried
              </SheetDescription>
              <dl className="text-caption flex flex-col">
                {Array.from({ length: 5 }, () => ERRORS)
                  .flat()
                  .map(([error, count], at) => (
                    <div
                      key={at}
                      className="border-hairline flex min-h-12 items-center justify-between gap-3 border-b"
                    >
                      <dt className="text-fg-2 min-w-0 font-mono wrap-anywhere">{error}</dt>
                      <dd className="text-fg-3 tabular-nums">{count}</dd>
                    </div>
                  ))}
              </dl>
            </SheetBody>
          </SheetContent>
        </Sheet>
      </Specimen>
    </SpecimenGroup>
  );
}
