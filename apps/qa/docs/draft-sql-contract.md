# Draft SQL 判斷合約

這是 draft 黑箱輸入的產品品質護欄，不是安全邊界或完整 SQL parser。目的是拒絕明確原始碼，保留一般操作敘述；不把極短、與自然語言同形的 SQL 當成可可靠辨識的內容。

issue title／body 與 qa.md 先移除完整 fenced blocks、HTML 註解。連續非空行合成陳述式，引號外的分號、空行或輸入結尾結束一段；移除 fence 後兩側文字仍會一起檢查。診斷保留命中 SQL 在原文的起始行號，只顯示來源與行號，不回印內容。planner 的文字也套用 SQL 檢查，但輸出中的 fence 直接拒絕。SQL 檢查保留行內引號，不先遮蔽反引號。

## 1. SQL 陳述式開頭

下列開頭不分大小寫，一律拒絕；不要求有分號、VALUES 或完整 SQL 本體：

- `INSERT INTO`
- `UPDATE <x> SET`
- `DELETE FROM`
- `CREATE TABLE`、`CREATE INDEX`、`CREATE VIEW`
- `ALTER TABLE`
- `DROP TABLE`、`DROP INDEX`、`DROP VIEW`
- `WITH <x> AS (`
- `TRUNCATE TABLE`

清單標記、前一行的說明文字不會隱藏這些開頭。

## 2. SELECT … FROM

符合任一條件即拒絕：

- 同一陳述式的引號外有全大寫 `SELECT`，後面任意位置有全大寫 `FROM`；不論中間的 projection 是什麼，也不因巢狀 SELECT 截斷。
- 不論大小寫，projection 或 FROM 後的文字含 SQL 記號：`*`、`||`、緊貼括號的函式呼叫（例如 `abs(balance)`）、比較運算子（`=`、`<>`、`!=`、`<=`、`>=`）、數字常值／負數、括號外的逗號分隔欄位、`DISTINCT`、`AS <別名>`、`WHERE`、`JOIN`、`GROUP BY`、`ORDER BY`、`LIMIT`、`HAVING` 或 `UNION`。

因此 `SELECT ABS(balance) FROM accounts;`、`SELECT LENGTH(email) FROM users;`、`SELECT (email) FROM users;`、`SELECT -1 FROM users;`、`SELECT email || 'x' FROM users;` 與跨行的 `select abs(balance)` / `from accounts;` 都拒絕。函式名稱和括號之間有空格的 `Select Count (items) from the menu;` 則是可接受的操作句。

掃描器遮蔽單引號、雙引號、反引號及方括號內的文字，保留原始位置；成對重複的結尾符號視為引號內的跳脫。夾在兩個字母間的撇號（如 `Don't`、`it's`、`user's`、`Bob's`）是一般字元，不參與開啟或關閉引號。引號內的 `from` 不配對 SELECT，分號不切段。引號本身不算 SQL 記號，必須符合全大寫規則或搭配其他記號才拒絕。

規則 2b 逐一檢查每個 SELECT 與後方第一個 FROM，中間遇到另一個 SELECT 不會停止。FROM 之後若另有 SELECT，後者自行檢查，避免前面的操作句借用其記號並誤報行號。

因此 `SELECT (select email) FROM users;`、`SELECT (Select email) FROM users;`、`SELECT ';' FROM users;` 與 `select 'a from b', count(*) from users;` 都拒絕。前一行的英文縮寫或所有格也不能遮住後續 SQL。下列第二行也會拒絕並回報第二行；第一行單獨出現仍放行：

```text
Select language from Settings
SELECT email FROM users;
```

## 3. 一般操作句

未命中前兩條的自然語言放行，包括：

- `Select language from Settings;`
- `Select Workspace from menu;`
- `Select a language from Settings;`
- `Select the workspace from the menu;`
- `Select language (English) from Settings;`
- `Select Workspace (default) from the menu;`
- `Select language (English, French) from Settings;`
- `Select language: English from Settings;`
- `Insert a new row into the table (optional);`
- `Update the profile, then delete the draft from the list;`
- `Create a table view from the menu;`
- `Drop the file into the upload area;`
- `With admin access (owner), open Settings;`
- `Let users open Settings (default);`
- `Return to Settings (default);`
- ``Click `Save` from the toolbar;``
- `Select the user's language from Settings;`
- `Don't select anything from the list;`
- `Select the user's language from Bob's Settings;`
- `Select language from Settings (it's the default);`
- `Select the "Pro" plan from the list;`
- `Select 'Monthly' from the billing menu;`
- ``Select `language` from Settings;``

第 2 條仍優先：兩個關鍵字都全大寫的操作句會拒絕。

## 4. 已知限制

`select email from users;`、`Select email from users;` 只有單一裸詞欄位與裸詞表名，無法和一般操作句區分，因此放行。同樣放行沒有其他 SQL 記號、SELECT／FROM 並非兩個都全大寫的純引號 SQL，例如：

- `select 'hello from world' from users;`
- `select "hello from world" from users;`
- `select ';' from users;`
- `select 'hello' from users;`
- ``select `email` from `users`;``

這是合約接受的已知限制，不代表 SQL 已被完整過濾。測試將這些案例明列為 `limitation`。

輸入拒絕須發生在任何模型 session 啟動前。planner 被拒時不能啟動 generator，也不能把被拒文字回填到重試 prompt；拒絕不能留下草稿產物。engine 表格與 draft API 整合測試涵蓋 title／body／qa.md／planner 四入口。
