# Extra checks (engines, phones) report (chromium, 2026-11-26 11:05 UTC)

5 of 10 checks passed against the running app with the live Meta models.

| ID | Check | Result | Seconds | Note |
|---|---|---|---|---|
| A11Y-01 | Axe scan of the choice screen, Step 1, the gate message, Steps 2 to 5, the terms drawer and the Guardian view | pass | 19.4 |  |
| A11Y-02 | Step 1 can be completed with the keyboard alone | pass | 2.8 |  |
| A11Y-03 | The Resume session banner is announced, scannable and works from the keyboard | FAIL | 61.9 | Error: [31mTimed out 60000ms waiting for [39m[2mexpect([22m[31mlocator[39m[2m).[22mtoBeVisible[2m()[22m |
| A11Y-04 | The Confirm and Undo card is announced and can be used from the keyboard | skipped | 0.0 |  |
| A11Y-99 | No serious or critical violations on any scanned screen | skipped | 0.0 |  |
| CB-01 | A sample card is scanned: the blurred copy is drawn and the name read from the card fills the empty name field | pass | 10.2 |  |
| CB-02 | The whole application by typing reaches Step 5, the draft PDF downloads and is read back in the browser | pass | 4.1 |  |
| CB-03 | The step gate refuses to move on with a field missing and names it | pass | 1.1 |  |
| MB | iPhone 13 (WebKit): choice screen, Step 1, step gate, Step 2 and the Guardian tab fit the screen | FAIL | 12.6 | Error: no sideways overflow on any screen |
| MB | Pixel 7 (Chromium): choice screen, Step 1, step gate, Step 2 and the Guardian tab fit the screen | FAIL | 14.2 | Error: no sideways overflow on any screen |
