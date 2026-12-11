# kurpilsi-data

[![On GitHub's Eye View](https://img.shields.io/badge/on-GitHub's_Eye_View-39d0ff)](https://johnnythetank.github.io/githubs-eye-view/#layers=lithuania-fuel-prices)

Daily Lithuanian fuel prices for the **KurPilsi** app, published with GitHub Pages.

Source: Lietuvos energetikos agentūra (LEA), [degalukainos.ena.lt](https://degalukainos.ena.lt/). Prices exclude loyalty-card discounts.

## How it works

- `.github/workflows/update.yml` runs every 30 minutes between 07:15 and 12:45 UTC.
- `scripts/update.mjs` converts the time to Europe/Vilnius, so summer and winter time are both handled:
  - It does nothing before **10:15** Vilnius time, or once today's data is already saved.
  - It downloads the LEA prices and checks them: the data must be from today, have more than 500 stations, and at most 2 % of prices outside 0.5–4 €/l.
  - If the data is fine, it saves it, commits it, and publishes `public/` to GitHub Pages.
  - If today's data isn't there yet, the next run tries again 30 minutes later.
  - On weekends and Lithuanian public holidays LEA publishes nothing. That is normal: the last data is kept and the run succeeds.
  - If a working day still has no valid data after **14:00**, the run fails, so GitHub sends an e-mail. This happens once per day, and the last good data is kept.
- Good data is never overwritten with empty or broken data.

## Files on GitHub Pages

| File | Content |
|---|---|
| `latest.json` | newest LEA data (same format as the LEA API) |
| `status.json` | `updatedAt`, `dataDate`, `stations`, `records`, `historyDays` (and `lastError` after a failure) |
| `history.json` | all daily summaries (average price per fuel: national, per brand, per municipality) |
| `history/YYYY-MM-DD.json` | one day's summary |
| `raw/YYYY-MM-DD.json` | compact copy of every station's prices for that day |

## Secrets

`LEA_TOKEN` is the bearer token for the LEA API. Set it in *Settings → Secrets and variables → Actions*.

## Manual run

Go to *Actions → Update fuel prices → Run workflow*. "Ignore the time window" is on by default.
