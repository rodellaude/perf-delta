# Perf-Delta — 10-Minute Team Presentation Speaker Notes

**Audience:** Non-technical stakeholders (Delivery Leads, PMs, BAs, Product Owners, QA & Engineering Leads)  
**Deck File:** [Perf-Delta_Team_Presentation.html](file:///c:/Projects/Reports/perf-delta/docs/Perf-Delta_Team_Presentation.html)

## Presenter Controls (in the HTML Deck)
- `→` / `←` or `Space` — Next / Previous slide
- `F` — Fullscreen mode
- `S` — Show / hide built-in Presenter Notes bar
- `T` — Start / pause the 10:00 countdown timer
- `G` — Slide Overview grid (jump to any slide)
- `L` — Toggle Dark / Low-Glare Light theme (great for bright meeting rooms)
- `Ctrl+P` (or **PDF** button) — Export crisp 16:9 landscape PDF (1 slide per page)

---

## 10-Minute Pacing & Talking Points

### Slide 1 (0:00–0:30) — Perf-Delta: Performance Clarity for Everyone
> "Welcome everyone! Today I want to show you Perf-Delta in 10 minutes. In short, it's our interactive dashboard that turns raw load-test numbers into clear, plain-English answers about whether our apps are fast, stable, and ready to release — without digging through spreadsheets."

### Slide 2 (0:30–1:30) — Why Performance Reports Usually Slow Teams Down
> "Think about how performance results are usually shared: huge spreadsheets, technical jargon, or static PDFs. When someone asks 'Did Checkout slow down compared to last month?', we normally have to wait for an engineer to re-slice data and send a new screenshot. Perf-Delta removes that waiting."

### Slide 3 (1:30–2:30) — Meet Perf-Delta
> "Three simple ideas: first, plain-English answers right at the top. Second, a live web dashboard anyone can click and filter safely. Third, it works with whatever testing tool a project already uses — so every project looks consistent."

### Slide 4 (2:30–3:30) — Read Any Test Run in 30 Seconds
> "You don't have to hunt for the verdict. Right at the top is the Executive Summary, a simple Passed/Degraded/Failed badge, and Apdex. Think of Apdex as a 0-to-1 'User Happiness' score: 0.94 or higher means almost every user had a fast, smooth experience; below 0.70 means users will notice real delays. And if you ever forget, just hover over it for a quick plain-English explanation."

### Slide 5 (3:30–4:30) — Did This Release Get Faster or Slower?
> "One test alone only tells half the story. In the top bar, you can pick up to 4 previous releases and immediately see green arrows where we got faster and red arrows where something slowed down — plus a Trends tab to catch gradual slowdowns over weeks."

### Slide 6 (4:30–5:30) — Click to Drill Down (No Technical Skills Needed)
> "If something looks slow, you don't need to wait on another report. Click any Application, Scenario, or Transaction row and a side panel slides open with its live timeline and errors. You can step from the high-level App down to a single user action and press Back anytime."

### Slide 7 (5:30–6:30) — Built for Effortless Sharing
> "Stakeholders don't need a login to view results — it's completely read-only so you can't break anything. Click **Share** to send your exact filtered view in Teams or Slack, **PNG** to paste any chart into a deck, **HTML** to download a single interactive offline report you can email to clients, or **Excel** on Transaction Breakdown to download a formatted `.xlsx` workbook with SLA highlights and baseline deltas — which even works inside the offline HTML file. Plus you can pick from 7 eye-friendly Dark and Low-Glare Light themes."

### Slide 8 (6:30–7:30) — Quietly Powerful Behind the Scenes
> "Without getting technical: it supports all major testing tools out of the box alongside deep Diagnostic Charts and Chart Studio, plugs into automated CI builds so results appear automatically, runs self-contained on Windows or Linux with no external cloud lock-in, and is hardened for corporate networks — with salted `scrypt` password hashing, `HttpOnly` secure sessions, brute-force login protection, strict security headers, read-only SQL sandboxing, and zero secrets in exports."

### Slide 9 (7:30–9:30) — Live 2-Minute Tour *(Switch to `http://localhost:8080`)*
1. **Overview (30s):** Point to the Executive Summary, hover over the **Apdex** badge so the tooltip pops up.
2. **Baseline + Drilldown (60s):** Select 1 baseline in the top bar, then click an **Application** or **Scenario** row to open the Slide-Over Drilldown Drawer and click into a child item.
3. **Sharing, Exports + Help (30s):** Toggle **Light / Dark** in the top bar, point to **Share**, **HTML**, and the **Excel** button on Transaction Breakdown, then open **Help & Glossary** to show the built-in Quick Start guide.

### Slide 10 (9:30–10:00) — Getting Started & Q&A
> "Nothing to install — just bookmark the team link, explore freely in read-only mode, and use **Help & Glossary** whenever you want a quick refresher. What questions do you have?"

---

## Likely Non-Technical Q&A Cheat Sheet

| Question | Plain-English Answer |
|---|---|
| **Do I need to install anything or create an account?** | No. Just open the team link in Chrome or Edge — viewing is open and read-only with no login needed. |
| **Can I accidentally break or delete anything by clicking around?** | No. All viewer actions (filtering, drilling down, comparing baselines, exporting) are 100% read-only. Changes require an Admin login. |
| **What does "P95" mean if someone asks?** | It means 95% of user requests finished at or faster than that time — a realistic measure of what almost all real users experience, without letting 1–2 freak outliers skew the number. |
| **Can we email a report to a client who isn't on our network?** | Yes! Click **HTML** in the top bar to download a single self-contained file (~1.3 MB). They just double-click it in their browser — interactive, with zero internet or server access needed. |
| **Can I still export results to Excel if I need a spreadsheet?** | Yes! Click **Excel** on the Transaction Breakdown table to download a formatted `.xlsx` workbook with SLA breach highlights, baseline delta columns, frozen headers, and auto-filters — and it works identically inside Offline HTML exports too. |
| **Is Perf-Delta safe to host on our corporate network?** | Yes. Viewing is read-only, while Admin access is hardened with salted `scrypt` password hashing, `HttpOnly` secure sessions, brute-force login rate limiting, strict HTTP security headers, read-only SQL sandboxing, and zero secrets in exports. |
| **What if another team uses a different load-testing tool?** | Perf-Delta supports JMeter, NeoLoad, k6, LoadRunner, Gatling, Locust, and custom CSV files — they all show up in the exact same clean format. |
