# Studio 自有 UI

此目錄由 Studio 維護，從 來源 monorepo `packages/ui` 的必要依賴閉包原樣複製。
來源 SHA、37 個直接入口及 86 個複製檔案的 SHA-256 見 [來源清單](../../docs/ui-source.md)。

- 本地相對 import 保留；app 透過 `@/ui/*` alias 引用。`app/globals.css` 載入本目錄 CSS 並掃描本地 source。
- 保留 React client directives 與 server-safe barrels；React／React DOM 使用 Studio 自己的 React 19 runtime，不複製或另裝第二份 React。原 UI 的 peers 為 `^19.2.4`，Studio 繼續使用相容 catalog 版本。
- Next Link 與永遠 online 的 loopback store 由 app Providers 注入 `runtime.tsx`；kit 不引入 Next、來源 monorepo auth、workspace context 或其他 app。
- tokens、controls、shell、specimens、theme 與 utilities 由 Studio owner 獨立維護。來源 monorepo web 與 `packages/ui` 繼續由 來源 monorepo 維護；兩邊不自動同步。同步修正時要明列來源 commit、審查差異，重跑 theme/utils/boundary tests 與多寬雙主題 browser/axe/像素比較。
- 新元件直接在此實作並加入本地 specimens；不要執行指向 `packages/ui` 的 primitive generator。copy/design lint 仍共用規則，僅 format-time 與 Dot/StatusPill 沿用來源的精確例外。

## 授權與來源

原始 `packages/ui` 與 repository root 在上述 SHA 沒有獨立 LICENSE/NOTICE，也沒有逐檔 copyright header；機械複製保留全部原註解，沒有宣告新的 來源 monorepo copyright owner 或重新授權。

Primitives 源自 shadcn/ui 的 Radix 設計，保留上游 [MIT 授權](https://github.com/shadcn-ui/ui/blob/main/LICENSE.md) 全文於 [SHADCN-LICENSE.txt](SHADCN-LICENSE.txt)。Radix、Sonner、Lucide、clsx、tailwind-merge、class-variance-authority、React 以 npm 依賴提供，原授權與 notices 隨各套件保留，沒有把其套件原始碼複製進來。

open-qa 的 Apache-2.0 是 epic 已定的公開產品目標；來源 monorepo 自有程式碼的權利人與再散布授權確認，以及完整成品的第三方 notices 審查，仍由公開 snapshot 工作處理。這個內部複製 PR 不執行公開或發佈。

## 複製後的本地修正

首次隔離 browser/axe 驗證發現 Details sheet 的捲動區不在鍵盤焦點順序中，觸發 `scrollable-region-focusable`。本地 `SheetBody` 預設 `tabIndex={0}`，讓鍵盤使用者進入並捲動內容；caller 仍可覆寫。此修正與機械複製、接線各自獨立 commit，沒有修改 來源 monorepo 原 kit。瀏覽器檢查涵蓋三寬雙主題的鍵盤捲動、focus trap／還原及 axe。
