"use client";

import { PHONE_QUERY } from "../lib/phone";
import { useMediaQuery } from "../lib/use-media-query";

/**
 * Below 768 px. The server render and the first paint say false, so use it
 * only for what draws after a read (rows a query returned) or when something
 * opens (a sheet in a dialog's place); what the first paint shows switches
 * with CSS (`max-md:`, `md:`), or the phone would see the desktop flash.
 */
export function useIsPhone(): boolean {
  return useMediaQuery(PHONE_QUERY);
}
