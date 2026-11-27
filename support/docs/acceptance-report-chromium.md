# Acceptance report (chromium, 2026-11-27 19:06 UTC)

7 of 8 checks passed against the running app with the live Meta models.

| ID | Check | Result | Seconds | Note |
|---|---|---|---|---|
| AC-01 | Customer explicitly accepts the co-browsing invitation | pass | 13.5 |  |
| AC-02 | A Hindi question gets an understandable reply in Hindi | pass | 19.8 |  |
| AC-03 | The agent identifies the current field from live page context | pass | 27.2 |  |
| AC-04 | A policy explanation cites the clause and highlights it | pass | 14.2 |  |
| AC-05 | An uploaded policy is read in the browser and answers cite the page | pass | 24.1 |  |
| AC-06 | The agent can use a screenshot of the screen | FAIL | 68.9 | Error: no matching reply to "Look at my screen: what colour is the Continue to Step 2 button?". New replies: ["I cannot see that button on your screen right now |
| AC-07 | A material answer the agent enters waits for Confirm or Undo | pass | 43.0 |  |
| AC-08 | The action executes only on the intended field | pass | 30.3 |  |
