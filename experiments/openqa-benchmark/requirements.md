# 12 benchmark requirements (verbatim step text)

Each scenario starts already signed in as admin, on the app's dashboard. Window 1280x720.

## bookstack/create_book
1. From the dashboard click 'Books' link in navigation -> Books listing page appears
2. Click 'Create New Book' link -> Book creation form opens with 'Save Book' button
3. Type 'New Book' in the Name field -> Name field contains typed text
4. Type 'New Book Description' in the Description textarea -> Description textarea contains typed text
5. Scroll the page down -> 'Cancel' and 'Save Book' buttons are visible
6. Click 'Save Book' button -> Page title contains 'New Book'
7. Click 'Books' link in navigation -> Books list (title, description) before and after is consistent with user activities

## bookstack/update_book
1. From the dashboard click 'Books' link in navigation -> Books listing page appears
2. Click on book title 'Book' -> Page contains title 'Book'
3. Click on 'Edit' link -> Edit book form is present with 'Book' in name field
4. Replace Name field with 'Updated Book' -> Name field contains replaced text
5. Replace Description field with 'Updated Book Description' -> Description textarea contains replaced text
6. Scroll the page down -> 'Cancel' and 'Save Book' buttons are visible
7. Click 'Save Book' button -> Page title contains 'Updated Book'
8. Click 'Books' link in navigation -> Books list before and after is consistent with user activities

## bookstack/create_sort_rule
1. From the dashboard click 'Settings' in navigation -> 'Features & Security' is active in sidebar.
2. Click on 'Sorting' in sidebar -> Sidebar has 'Sorting' as active. Page with title 'Sorting' and 'Create Sort Rule' button appear
3. Click on 'Create Sort Rule' button -> Page with title 'Create Sort Rule' is shown
4. Type 'New Sort Rule' in sort rule name input field -> Input field contains typed text
5. Scroll the page down -> A 'Save' button appears
6. Click on the plus button for 'Name - Alphabetical (Asc)' -> Sort operation moved to 'Configured Operations' list
7. Click 'Save' -> Sort rules list before and after is consistent with user's newly created sort rule

## bookstack/delete_book
1. From the dashboard click 'Books' link in navigation -> Books listing page appears
2. Click on book title 'Book2' -> Page contains title 'Book2'
3. Click on 'Delete' -> Delete confirmation page is shown
4. Click on 'Confirm' -> The books list before deletion equals the books list after deletion plus exactly the deleted book (book titles only).

## bookstack/search
1. Click on search icon button -> Search results page appear with 'Update Search' button
2. Click on 'Books' link in navigation -> Books listing page is shown
3. Click on book title 'Book2' -> The chapters and pages in 'Book2' is consistent with previous search results

## bookstack/settings
1. From the dashboard click 'Settings' in navigation -> Page with 'Save Settings' button appear
2. Click on 'Customization' in sidebar -> Page with title 'Customization' and 'Save Settings' button appear
3. Click on 'Registration' in sidebar -> Page with title 'Registration' and 'Save Settings' button appear
4. Click on 'Sorting' in sidebar -> Page with title 'Sorting' and 'Create Sort Rule' button appear

## invoiceninja/create_invoice
1. From the dashboard click 'Invoices' in the sidebar -> A table of invoices is displayed (no need to check columns)
2. Click 'New Invoice' -> A 'New Invoice' form with 'Create' tab is shown
3. Click 'company_name' in 'Client' dropdown -> The contacts for client is shown
4. Click '+ Add Item' -> A line with quantity 1 is present
5. Type '200' in 'Unit Cost' -> The unit cost is updated as 200
6. Click 'Save' -> Saved invoice has subtotal of 200

## invoiceninja/view_quote_details
1. From the dashboard click 'Quotes' in the sidebar -> A table of quotes is shown
2. Click on the quote number '123456' -> The quoted products calculation is consistent with subtotal

## invoiceninja/stop_recurring_invoice
1. From the dashboard click 'Recurring Invoices' in the sidebar -> A table of recurring invoices is shown
2. Check the checkbox of recurring invoice number '123456' in the table -> The checkbox becomes checked, 'Actions' dropdown button becomes enabled
3. Click on the 'Actions' dropdown button -> A dropdown containing 'Stop' option is shown
4. Click on the 'Stop' button -> The status of the invoice changes to 'Paused'
5. Click on 'Dashboard' in the sidebar -> The 'Upcoming Recurring Invoices' panel no longer contains invoices

## invoiceninja/disable_quotes_module
1. From the dashboard click the company logo on the top left -> A dropdown containing 'Account Management' option is shown
2. Click on 'Account Management' option -> Page with title 'Account Management' in top bar is shown
3. Click on 'Enabled Modules' tab -> Enabled Modules section with toggle buttons is shown
4. Click on the third toggle button ('Quotes') in 'Enabled Modules' -> The 'Quotes' toggle button is untoggled
5. Click on 'Save' button -> The 'Quotes' option is no longer in the sidebar
6. Click on 'Dashboard' in the sidebar -> The 'Upcoming Quotes' and 'Expired Quotes' panel are no longer visible in the dashboard

## invoiceninja/view_invoice_details
1. From the dashboard click 'Invoices' in the sidebar -> A table of invoices is shown
2. Click the invoice number '123456' -> The invoiced products calculation is consistent with subtotal

## invoiceninja/view_products
1. Click 'Products' in the sidebar -> A table of products with 10 rows and pagination at the bottom is shown
