"use client";
import { createContext, type ReactNode, type Dispatch, type SetStateAction } from "react";
export const DetailTitleContext = createContext<(title: string) => void>(() => {});

export const DetailActionsContext = createContext<Dispatch<SetStateAction<ReactNode>>>(() => {});
