"use client";

import { useEffect } from "react";

import { trackInputModality } from "./lib/input-modality";

/** Mounted once in the root layout; see `lib/input-modality.ts`. */
export function InputModality() {
  useEffect(() => trackInputModality(), []);
  return null;
}
