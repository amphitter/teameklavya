# Browser checks

Real-browser checks for the interface, run against the production build. They
mock the API, so they test the interface — not the server.

| Script | What it checks |
| --- | --- |
| `stage-c.js` | Command bar (keyboard, search, Esc), dashboard (greeting, next ticket, checklist, profile completion, For you, trending, recently viewed), offline banner, phone layout, and an axe-core scan of the dashboard at both sizes. 33 checks. |
| `axe-sweep.js` | axe-core over 18 routes; prints one line per route and samples of every serious or critical rule. `THEME=dark` for the dark theme. |

They are not part of `npm test`: a Chromium binary in `npm ci` would slow every
CI job, and these need a running build. Wiring them into CI is Stage G3.

## Running them

```bash
# once, in a scratch directory outside the repo
mkdir -p /tmp/browser-deps && cd /tmp/browser-deps && npm init -y
npm install playwright-core@1 @sparticuz/chromium axe-core

cd frontend
npm run build            # offline: NEXT_FONT_GOOGLE_MOCKED_RESPONSES must point
                         # at a file with a real @font-face rule
BROWSER_DEPS=/tmp/browser-deps ./tests/browser/run.sh stage-c.js
BROWSER_DEPS=/tmp/browser-deps THEME=dark ./tests/browser/run.sh axe-sweep.js
```

`run.sh` starts `next start` on `PORT` (3115 by default), runs the script and
stops the server.

## Notes on the sandbox Chromium

- `@sparticuz/chromium` exports `{ __esModule, default }` — use `.default`.
- It only unpacks its shared libraries on Amazon Linux. Elsewhere, inflate
  `node_modules/@sparticuz/chromium/bin/al2023.tar.br` and put the resulting
  `lib` on `LD_LIBRARY_PATH`, or Chromium fails with
  `libnspr4.so: cannot open shared object file`. `executablePath()` does this
  for you when the archive is in place.
- Launch with `args: ["--no-sandbox", "--disable-dev-shm-usage"]`. Do not pass
  the package's own `args`: they include `--disable-web-security`.
- Injecting axe with `page.addScriptTag` fails against this app, correctly —
  the enforced Content-Security-Policy forbids inline scripts. The scripts
  evaluate it through the debugger instead (`page.evaluate(source)`).
