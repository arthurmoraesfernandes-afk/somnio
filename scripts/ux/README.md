# UX journeys

Drive the real Electron build like a user: views, menus, pickers, window sizes, themes, keyboard.
Not part of `npm run check`; run by hand (cloud sessions have Chromium + Playwright installed).

```sh
npm run build
node scripts/ux/gen-demo.mjs /tmp/ux/home            # demo HOME: git projects + Claude/Codex/Gemini history
xvfb-run -a -s "-screen 0 2000x1400x24" node scripts/ux/launch.mjs /tmp/ux/home 9333 &
node scripts/ux/tour.mjs                              # every view x theme x size, screenshots + audits
node scripts/ux/crawl.mjs new settings "session:Release notes"   # click every control in a view
node scripts/ux/wco.mjs                               # fails if any control sits under the window buttons or a drag region, on every view
node scripts/ux/run.mjs 'await s.size(720,500); await page.keyboard.press("Control+k"); await s.shot("x")'
```

Output goes to `/tmp/ux/out` (`UX_OUT`): screenshots plus `report.txt`, which lists what the
audit flags (page scrolling sideways, controls outside the window, text overflowing without an
ellipsis, unnamed icon buttons) and console errors. `launch.mjs` also serves a control port (CDP
port + 1) that resizes the real window. With `SOMNIO_CLAUDE_OAUTH_TOKEN` set, Claude sessions run
for real; `run.mjs` can add the fake ACP agent from `packages/server/test/fixtures` with
`s.rpc("agents.save", ...)` for permission, crash and hang flows.
