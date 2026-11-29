# @corvo/eslint-config 不變式

人 review 這份清單；每條都由右欄的測試守住。

| 不變式                                                                                                                                                                                                                                                                    | 測試                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| `corvo-guards/max-lines`：超過 1,000 行程式碼（不算空行和註解）就報錯，之後每多 100 行多一個錯，所以已經超過的檔案在 `eslint-suppressions.json` 記下的數量擋得住它再長；`max-lines-warning` 超過 500 行警告；generated 檔（`generated/`、`*.gen.*`、`*.generated.*`）不算 | `guards/guards.test.js` |
| `corvo-guards/no-internal-vi-mock`：`vi.mock`、`vi.doMock` 不能 mock `./`、`../` 或 `@/` 開頭的路徑；mock package 可以                                                                                                                                                    | `guards/guards.test.js` |
| `corvo-guards/no-ticket-refs`：註解裡不能有 issue 編號（`#` 加兩位以上數字）或流程代號（`K273`、`H81`、`H-2`、`F-10`、`KL-4`、`UX-16`、`Q12.1`）；一個字母加一位數字（`H1`、`F1`、`Q4`）、`H264`、invariant 的 ID（`SL3`、`HE2`）和別的 repo 的 `owner/repo#1234` 可以    | `guards/guards.test.js` |
| `corvo-guards/no-guard-disable`：上面的規則不能用註解關掉，整片的 `eslint-disable` 也關不掉 guard 的回報；`eslint-disable` 一定要寫規則名稱                                                                                                                               | `guards/guards.test.js` |
