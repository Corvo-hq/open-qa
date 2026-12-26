import type { AssertionSite } from "./inspect";

type Mutation = { kind: "dom" | "url" | "inversion"; setup: string; reason?: string };
function mutationFor(site: AssertionSite): Mutation {
  const { subject, expected, matcher, negative } = site;
  const inversion = (reason: string): Mutation => ({ kind: "inversion", setup: "", reason });
  if (site.poll) {
    const target = /^\(\)\s*=>\s*inViewport\((.+)\)$/s.exec(subject)?.[1];
    if (target)
      return {
        kind: "dom",
        setup: `await (${target}).evaluateAll(nodes => nodes.forEach(el => el.style.setProperty("display", "none", "important")));`,
      };
    const images = /^\(\)\s*=>\s*brokenImages\((\w+)\)$/s.exec(subject)?.[1];
    if (images)
      return {
        kind: "dom",
        setup: `await ${images}.evaluate(() => {const image=document.createElement("img");image.src="data:image/png;base64,AA==";document.body.append(image);});`,
      };
    if (
      subject.includes("scrollY + innerHeight >= document.documentElement.scrollHeight") &&
      ["true", "false"].includes(expected[0] ?? "")
    ) {
      const forceBottom = (expected[0] === "false") !== negative;
      const change = forceBottom
        ? 'document.body.style.cssText+=";position:fixed!important;inset:0!important;overflow:hidden!important";document.documentElement.style.overflow="hidden";'
        : 'const gap=document.createElement("div");gap.style.height="300vh";document.body.append(gap);scrollTo({top:0,behavior:"instant"});';
      return { kind: "dom", setup: `await page.evaluate(()=>{${change}});` };
    }
    if (/page\.evaluate\(\(\) => (?:window\.)?scrollY/.test(subject))
      return {
        kind: "dom",
        setup:
          'await page.evaluate(() => { const gap=document.createElement("div"); gap.style.height="300vh"; document.body.append(gap); scrollTo({top:window.scrollY === 0 ? 200 : 0, behavior:"instant"}); });',
      };
    return inversion("Polling callback has no supported browser mutation");
  }
  if (matcher === "toHaveURL" && !negative)
    return {
      kind: "url",
      setup: 'await actual.evaluate(() => history.replaceState(null, "", "/__open_qa_verify__"));',
    };
  if (matcher === "toHaveTitle" && !negative)
    return { kind: "dom", setup: 'await actual.evaluate(() => {document.title="";});' };
  const operations: Record<string, string> = {
    toBeHidden:
      'el.hidden=false;el.style.setProperty("display","block","important");el.style.setProperty("visibility","visible","important")',
    toBeVisible: 'el.style.setProperty("display","none","important")',
    toBeInViewport: 'el.style.setProperty("display","none","important")',
    toHaveValue: 'el.value = el.value ? "" : "open-qa-mutation"',
    toHaveText: 'el.textContent = el.textContent ? "" : "open-qa-mutation"',
    toContainText: 'el.textContent = ""',
    toBeEnabled: "el.disabled = true",
    toBeDisabled: "el.disabled = false",
    toBeChecked: 'el.checked = false; el.setAttribute("aria-checked","false")',
    toHaveCount: "el.remove()",
    toHaveAttribute: "el.removeAttribute(arg)",
  };
  const negativeOperations: Record<string, string> = {
    toBeVisible: operations.toBeHidden!,
    toBeHidden: operations.toBeVisible!,
    toBeInViewport: 'el.scrollIntoView({block:"center",behavior:"instant"})',
    toBeEnabled: "el.disabled=false",
    toBeDisabled: "el.disabled=true",
    toBeChecked: 'el.checked=true;el.setAttribute("aria-checked","true")',
    toHaveText: "el.textContent=arg",
    toContainText: "el.textContent=arg",
    toHaveValue: "el.value=arg",
    toHaveAttribute: "el.setAttribute(arg[0],arg[1])",
  };
  const changingValue =
    negative && ["toHaveText", "toContainText", "toHaveValue", "toHaveAttribute"].includes(matcher);
  const valueIndex = matcher === "toHaveAttribute" ? 1 : 0;
  if (changingValue && !/^["']/.test(expected[valueIndex] ?? ""))
    return inversion("Expected value is not a literal browser value");
  const operation = negative ? negativeOperations[matcher] : operations[matcher];
  const arg =
    matcher === "toHaveAttribute"
      ? negative
        ? `[${expected[0]},${expected[1]}]`
        : expected[0]
      : changingValue
        ? expected[0]
        : "undefined";
  if (operation && arg) {
    // Never count an empty selection or failed injection as failure proof.
    return {
      kind: "dom",
      setup: `const count = await actual.evaluateAll((nodes,arg) => {for(const el of nodes){${operation}} return nodes.length;}, ${arg}); if(!count) throw Error("OPEN_QA_NO_MUTATION_TARGET");`,
    };
  }
  return inversion("No supported browser mutation for this subject and matcher");
}

export function transform(site: AssertionSite, tag: string, forced = false) {
  const mutation = forced
    ? { kind: "inversion", setup: "", reason: "Locator had no DOM node to mutate" }
    : mutationFor(site);
  const original = site.poll ? site.subject : "actual";
  const label = JSON.stringify(tag);
  const message = site.poll ? `{...(${site.options || "{}"}),message:${label}}` : label;
  const ending = mutation.kind === "inversion" ? site.inverse : site.after;
  const assertion = `${site.before}${site.call}(${original},${message})${ending}`;
  // Inversion remains synchronous for synchronous third-party specs.
  const expression =
    site.poll || !site.subject
      ? mutation.setup
        ? `(async()=>{${mutation.setup}return ${assertion}})()`
        : assertion
      : `(${mutation.setup ? "async " : ""}actual=>{${mutation.setup}return ${assertion}})(${site.subject})`;
  const plugin = `module.exports = ({template,types:t}) => ({visitor:{CallExpression(path,state){
    const loc=path.node.loc?.start;
    if(state.filename !== ${JSON.stringify(site.file)} || !loc || loc.line !== ${site.line} || loc.column !== ${site.column - 1}) return;
    const replacement=template.expression.ast(${JSON.stringify(expression)});
    t.inherits(replacement,path.node); path.replaceWith(replacement); path.skip();
  }}});`;
  return { plugin, kind: mutation.kind, reason: mutation.reason };
}
