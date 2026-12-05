# Link card images

Hosti serves these two 1200×630 PNGs at `/og/hosti-card.png` and
`/og/hosti-private.png`. Shared bundles without their own card point at the
first. The pin gate and the share 404 point at the second. Keep each PNG under
150 KB.

The `.html` files are the sources. They use `card.css`, the app icon and the
same Fraunces and Instrument Sans files the catalog loads from
`fonts.bunny.net`. From the repository root, render with an installed Chromium
or Chrome:

```bash
for card in hosti-card hosti-private; do
  google-chrome --headless --disable-gpu --hide-scrollbars \
    --user-data-dir="$(mktemp -d /tmp/hosti-og-render.XXXXXX)" \
    --force-device-scale-factor=1 --window-size=1200,630 \
    --virtual-time-budget=5000 \
    --screenshot="$PWD/apps/web/og/$card.png" \
    "file://$PWD/apps/web/og/$card.html"
done
```
