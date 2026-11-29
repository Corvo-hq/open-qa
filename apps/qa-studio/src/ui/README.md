# Studio 自有 UI

此目錄由 Studio 維護，包含 tokens、controls、shell、specimens、theme 與 utilities。

- 本地相對 import 保留；app 透過 `@/ui/*` alias 引用。`app/globals.css` 載入本目錄 CSS 並掃描本地 source。
- 保留 React client directives 與 server-safe barrels；React／React DOM 使用 Studio 自己的 React 19 runtime。
- Next Link 與永遠 online 的 loopback store 由 app Providers 注入 `runtime.tsx`；kit 不引入 Next、auth 或 workspace context。
- 新元件在此實作並加入本地 specimens。修改後重跑 theme/utils/boundary tests 與多寬雙主題 browser/axe/像素比較。
- copy/design lint 共用規則；format-time 與 Dot/StatusPill 保留各自的精確例外。

## 授權

專案程式碼依 repository root 的 Apache-2.0 LICENSE 與 NOTICE 授權。
Primitives 使用 shadcn/ui 的 Radix 設計，保留上游 [MIT 授權](https://github.com/shadcn-ui/ui/blob/main/LICENSE.md) 全文於 [SHADCN-LICENSE.txt](SHADCN-LICENSE.txt)。Radix、Sonner、Lucide、clsx、tailwind-merge、class-variance-authority、React 以 npm 依賴提供，原授權與 notices 隨各套件保留。

## 無障礙驗證

`SheetBody` 預設 `tabIndex={0}`，讓鍵盤使用者進入並捲動內容；caller 仍可覆寫。瀏覽器檢查涵蓋三寬雙主題的鍵盤捲動、focus trap／還原及 axe。
