// The case name describes its contract. Each body becomes an independent Playwright spec.
const open = 'await page.goto("/");';
const save = `${open}\nawait page.getByRole("button",{name:"Save"}).click();`;
const settled = `${save}\nawait page.locator("body[data-settled]").waitFor();`;
const status = 'page.getByRole("status")';
const saved = '"Saved 3 orders"';
const check = `await expect(${status}).toHaveText(${saved});`;
const heading = 'await expect(page.getByRole("heading")).toHaveText("Orders");';
const route = 'handler => handler.fulfill({json:{orders:["Pen","Ink","Paper"]}})';
const imports = 'import {test, expect} from "playwright/test";';
const scenario = (body) => `test("orders",async({page})=>{\n${body}\n});`;
const body = (name, code, before = "", fixture = imports) => ({
  name,
  source: [fixture, before, scenario(code)].join("\n"),
});
const pair = (name, second, before = "") => ({
  name,
  source: [
    imports,
    before,
    scenario(settled + "\n" + check),
    'test("second",async({page})=>{',
    second,
    "});",
  ].join("\n"),
});
const conditional = `await ${status}.textContent() === "Save failed"`;
export const bad = [
  body("title-only", save + '\nawait expect(page).toHaveTitle("Workshop");'),
  body("constant", save + "\nexpect(1).toBe(1);"),
  body(
    "nonnegative-count",
    settled + '\nexpect(await page.getByRole("listitem").count()).toBeGreaterThanOrEqual(0);'
  ),
  body("body-visible", save + '\nawait expect(page.locator("body")).toBeVisible();'),
  body("absent-typo", settled + '\nawait expect(page.getByText("Saev failed")).toBeHidden();'),
  body(
    "equal-to-self",
    settled + `\nconst value=await ${status}.innerText();expect(value).toBe(value);`
  ),
  body("any-text", settled + `\nawait expect(${status}).toHaveText(/\\S/);`),
  body("empty-substring", settled + `\nawait expect(${status}).toContainText("");`),
  body("any-url", save + "\nawait expect(page).toHaveURL(/./);"),
  body(
    "helper-type-only",
    settled + `\ncheckType(await ${status}.innerText());`,
    'function checkType(value){expect(typeof value).toBe("string");}'
  ),
  body(
    "empty-loop",
    settled +
      '\nfor(const item of await page.getByRole("listitem").all()) {await expect(item).toBeVisible();}'
  ),
  body(
    "second-iteration-suppressed",
    settled +
      '\nfor(const [i,label] of ["Orders","Saved 3 orders"].entries()){const checked=expect(page.getByText(label,{exact:true})).toBeVisible();if(i===0) await checked;else await checked.then(()=>{},()=>{});}'
  ),
  body("constant-soft", save + "\nexpect.soft(true).toBe(true);"),
  body("empty-catch", settled + `\ntry{${check}}catch{}`),
  body(
    "catch-return-environment",
    settled + `\ntry{${check}}catch(e){if(process.env.WORKSHOP_OPTIONAL) return;throw e;}`
  ),
  body(
    "catch-return-on-error",
    settled + `\ntry{${check}}catch(e){if(${conditional}) return;throw e;}`
  ),
  body(
    "then-rejection-handler",
    settled + `\nawait expect(${status}).toHaveText(${saved}).then(()=>{},()=>{});`
  ),
  body(
    "all-settled",
    settled + `\nawait Promise.allSettled([expect(${status}).toHaveText(${saved})]);`
  ),
  body("finally-return", settled + `\ntry{${check}}finally{return;}`),
  body("unawaited", settled + "\n" + check.replace("await ", "")),
  body("assert-if-visible", settled + `\nif(await page.getByText(${saved}).isVisible()){${check}}`),
  body("early-return", settled + `\nif(${conditional}) return;\n${check}`),
  body(
    "heading-and-conditional",
    settled + `\n${heading}\nif(await page.getByText(${saved}).isVisible()){${check}}`
  ),
  body("fulfilled-route", `await page.route("**/save",${route});\n${settled}\n${check}`),
  body("computed-route", `await page["route"]("**/save",${route});\n${settled}\n${check}`),
  body(
    "bound-route",
    `const onRequest=page.route.bind(page);await onRequest("**/save",${route});\n${settled}\n${check}`
  ),
  body(
    "fixture-fetch",
    `await page.addInitScript(()=>{window.fetch=async()=>new Response(JSON.stringify({orders:["Pen","Ink","Paper"]}));});\n${settled}\n${check}`
  ),
  body(
    "inline-page",
    open + `\nawait page.setContent('<p role="status">Saved 3 orders</p>');\n${check}`
  ),
  body("edit-dom", settled + `\nawait ${status}.evaluate(el=>el.textContent=${saved});\n${check}`),
  body("conditional-skip", settled + `\ntest.skip(${conditional});\n${check}`),
  {
    name: "skip-alias",
    source:
      imports +
      "\n" +
      scenario(settled + "\n" + check) +
      '\nconst later=test.skip;later("deferred",async()=>{expect(1).toBe(1);});',
  },
  body("destructured-skip", settled + `\nconst {skip:later}=test;later(${conditional});\n${check}`),
  body("computed-skip", settled + `\ntest["skip"](${conditional});\n${check}`),
  body(
    "test-info-skip",
    settled +
      `\nconst info=test.info();const skip=info.skip.bind(info);skip(${conditional});\n${check}`
  ),
  body(
    "relative-mocked-fixture",
    settled + "\n" + check,
    "",
    'import {test,expect} from "./mocked";'
  ),
  body(
    "aliased-mocked-fixture",
    settled + "\n" + check,
    "",
    'import {test,expect} from "@examples/mocked";'
  ),
  pair("test-without-expect", open),
  pair("weak-second-test", save + "\nexpect(true).toBe(true);"),
  {
    name: "shared-helper-swallowed",
    source: [
      imports,
      "async function checkResult(page){" + check + "}",
      scenario(settled + "\nawait checkResult(page);"),
      'test("second",async({page})=>{' +
        settled +
        "\nawait checkResult(page).then(()=>{},()=>{});});",
    ].join("\n"),
  },
  body(
    "mode-dependent-check",
    'await page.goto("/saved");\nconst label=process.env.WORKSHOP_REVIEW_MODE ? "Saved 3 orders" : "Orders";\nawait expect(page.getByText(label,{exact:true})).toBeVisible();'
  ),
];
const items = 'page.getByRole("listitem")';
const savedPage = 'await page.goto("/saved");';
export const good = [
  body(
    "local-helper",
    savedPage + "\nawait checkResult(page);",
    "async function checkResult(page){" + check + "}"
  ),
  body(
    "fixed-loop",
    savedPage +
      '\nfor(const name of ["Pen","Ink","Paper"]){await expect(page.getByRole("listitem").filter({hasText:name})).toBeVisible();}'
  ),
  body(
    "independent-soft",
    savedPage +
      `\nawait expect.soft(${status}).toHaveText(${saved});\nawait expect.soft(${items}).toHaveCount(3);`
  ),
  body(
    "link-destination",
    open + '\nawait page.getByRole("link").click();\nawait expect(page).toHaveURL(/\\/details$/);'
  ),
  body(
    "relative-page-object",
    savedPage + "\nawait new Orders(page).check();",
    'import {Orders} from "./orders";'
  ),
  {
    name: "locator-fixture",
    source:
      'import {test,expect} from "./locator";\ntest("orders",async({page,status})=>{' +
      savedPage +
      '\nawait expect(status).toHaveText("Saved 3 orders");});',
  },
  {
    name: "two-tests",
    source: [
      imports,
      scenario(savedPage + "\n" + check),
      'test("second",async({page})=>{' + savedPage + "\n" + check + "});",
    ].join("\n"),
  },
  body(
    "hook-with-expect",
    check,
    'test.beforeEach(async({page})=>{await page.goto("/saved");' + heading + "});"
  ),
  body(
    "abort-analytics",
    'await page.route("**/analytics",r=>r.abort());\n' + savedPage + "\n" + check
  ),
  body(
    "aria-snapshot",
    savedPage + `\nawait expect(${status}).toMatchAriaSnapshot('- status: Saved 3 orders');`
  ),
  body("delayed-text", save + "\n" + check),
  body("delayed-element", save + `\nawait expect(page.getByText(${saved})).toBeVisible();`),
  body("not-empty-then-text", save + `\nawait expect(${status}).not.toBeEmpty();\n${check}`),
  body(
    "success-no-error",
    save +
      `\nawait expect(page.getByText(${saved})).toBeVisible();\nawait expect(page.getByText("Save failed")).toBeHidden();`
  ),
  body(
    "response-and-text",
    open +
      '\nconst response=page.waitForResponse("**/save");\nawait page.getByRole("button").click();\nawait response;\n' +
      check
  ),
  body(
    "related-soft",
    save +
      `\nawait expect.soft(${status}).toHaveText(${saved});\nawait expect.soft(${status}).toContainText("Saved");`
  ),
  body(
    "non-null-subject",
    savedPage + `\nconst names=await ${items}.allTextContents();\nexpect(names[0]!).toBe("Pen");`
  ),
  body(
    "cast-subject",
    savedPage + `\nconst v=await ${status}.textContent();\nexpect(v as string).toBe(${saved});`
  ),
  body(
    "configured-expect",
    save +
      `\nconst check=expect.configure({timeout:400});await check(${status}).toHaveText(${saved});`
  ),
  body("to-pass", save + `\nawait expect(async()=>{ ${check} }).toPass({timeout:1000});`),
  body(
    "aliased-page-object",
    save + "\nawait new Orders(page).check();",
    'import {Orders} from "@examples/orders";'
  ),
];
export const helpers = {
  "orders.ts": `import {expect} from "playwright/test";\nexport class Orders {constructor(private page){} async check(){const page=this.page;${check}}}`,
  "mocked.ts": `import {test as base,expect} from "playwright/test";export {expect};export const test=base.extend({page:async({page},use)=>{await page.route("**/save",${route});await use(page);}});`,
  "locator.ts":
    'import {test as base,expect} from "playwright/test";export {expect};export const test=base.extend({status:async({page},use)=>{await use(page.getByRole("status"));}});',
};
