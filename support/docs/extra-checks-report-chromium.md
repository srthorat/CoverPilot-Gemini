# Extra checks (engines, phones) report (chromium, 2026-11-22 10:44 UTC)

2 of 7 checks passed against the running app with the live Meta models.

| ID | Check | Result | Seconds | Note |
|---|---|---|---|---|
| A11Y-01 | Axe scan of the choice screen, Step 1, the gate message, Steps 2 to 5, the terms drawer and the Guardian view | pass | 21.1 |  |
| A11Y-02 | Step 1 can be completed with the keyboard alone | pass | 0.8 |  |
| A11Y-03 | The Resume session banner is announced, scannable and works from the keyboard | FAIL | 78.2 | Error: [31mTimed out 60000ms waiting for [39m[2mexpect([22m[31mlocator[39m[2m).[22mtoBeVisible[2m()[22m |
| A11Y-04 | The Confirm and Undo card is announced and can be used from the keyboard | skipped | 0.0 |  |
| A11Y-99 | No serious or critical violations on any scanned screen | skipped | 0.0 |  |
| MB | iPhone 13 (WebKit): choice screen, Step 1, step gate, Step 2 and the Guardian tab fit the screen | FAIL | 15.9 | Error: no sideways overflow on any screen |
| MB | Pixel 7 (Chromium): choice screen, Step 1, step gate, Step 2 and the Guardian tab fit the screen | FAIL | 11.6 | Error: no sideways overflow on any screen |
