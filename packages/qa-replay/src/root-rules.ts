// CSSOM has already parsed declarations, comments and grouping rules. In its
// serialized selector, omit quoted strings and escaped characters from matching.
const selectorTokens =
  /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\\[\s\S]|:root(?![-\w\\\u0080-\uFFFF])/gi;

function patchRules(rules: CSSRuleList) {
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (rule instanceof CSSStyleRule && rule.selectorText.includes(":root")) {
      // Only the reconstructed document element qualifies. :where() keeps
      // the original one-pseudo-class specificity, including inside :not().
      const selector = rule.selectorText.replace(selectorTokens, (token) =>
        token.toLowerCase() === ":root"
          ? ":where(:host([data-rrweb-surface]) > html):first-of-type"
          : token
      );
      if (selector !== rule.selectorText) rule.selectorText = selector;
    }
    if (rule instanceof CSSImportRule && rule.styleSheet) patchRootRules(rule.styleSheet);
    if ("cssRules" in rule) patchRules((rule as CSSGroupingRule).cssRules);
  }
}

export function patchRootRules(sheet: CSSStyleSheet) {
  let rules: CSSRuleList;
  try {
    rules = sheet.cssRules;
  } catch {
    // The browser can withhold rules for an unreadable or blocked link.
    return;
  }
  patchRules(rules);
}
