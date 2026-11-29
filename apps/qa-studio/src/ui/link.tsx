"use client";

import { useUiLink, type LinkProps } from "./runtime";

export default function Link(props: LinkProps) {
  const RouterLink = useUiLink();
  // The provider supplies a stable component type; this render only reads it from context.
  // eslint-disable-next-line react-hooks/static-components
  return <RouterLink {...props} />;
}
