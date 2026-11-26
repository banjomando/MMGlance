# MMGlance (HA Glance)

A MemoMind One plugin that shows live Home Assistant sensor readings on the
glasses HUD, with a few one-tap quick actions on the glasses button.

> Unofficial. Not affiliated with or endorsed by Home Assistant, Nabu Casa,
> or MemoMind. "HA Glance" is a working title.

![Phone picker and the glasses card showing live sensors](docs/screenshots/sensors.png)

![Quick-actions menu on the glasses](docs/screenshots/quick-actions.png)

*Screenshots from MemoMind Plugin Studio's simulator.*

## What you need

- MemoMind One glasses, the MemoMind phone app, and **developer/sideloading
  access** (the plugin store isn't open yet, so this installs as a developer
  plugin).
- MemoMind **Plugin Studio** on your computer (desktop app).
- A Home Assistant instance reachable over **HTTPS**, such as a Nabu Casa
  remote address (`xxxx.ui.nabu.casa`). Custom domains are not covered by the
  plugin's current security policy.
- The MemoMind SDK file `gm-plugin-web-sdk.esm.js` from your own Plugin
  Studio folder. It is not included in this repo.

## Install

1. Copy the `plugin/` folder somewhere in your Plugin Studio workspace.
2. Create `plugin/vendor/` and put `gm-plugin-web-sdk.esm.js` in it
   (copy it from any example plugin in Plugin Studio, such as
   `examples/RPG/vendor/`).
3. In Plugin Studio, point the phone plugin workspace at the `plugin/` folder.
4. In the glasses selection, choose the **GM Web Bridge** glasses plugin.
   Display writes need it running on the glasses.
5. Load it to your phone by scanning the QR code in Plugin Studio, and keep
   the MemoMind app **open in the foreground** while you use it. The plugin
   pauses when the app is in the background.

## Connect to Home Assistant

1. In Home Assistant: profile -> Security -> Long-lived access tokens ->
   Create token. Copy it; it's shown only once.
2. In the plugin, enter your address and the token, then tap Connect.
3. Open a room (or device group) and tick the sensors to show. They appear
   under "On your glasses" at the top, where the arrows reorder them and the
   x removes one. Six fit per glasses page.

Consider creating a dedicated Home Assistant user for the token. It's stored
in the plugin's storage on your phone.

## Glasses button

- **Single click:** next page (or move the highlight in the quick-actions menu).
- **Double click:** open the quick-actions menu; in the menu, run the
  highlighted item. "Back" or about 8 seconds idle leaves the menu.
- **Long press** is never used. That's how you exit the plugin.

Quick actions: add up to 5 lights, switches, scripts, scenes, automations or
buttons under "Quick actions" on the phone. Locks, covers (garage doors),
alarms and climate are excluded on purpose. Running an action works with any
token allowed to call that service.

## Organising sensors

With an **administrator** token the picker groups entities Room -> Device
like Home Assistant does, and hides disabled, hidden and diagnostic entities.
With a non-admin token, or if the registry can't be read, it falls back to
one group per type. Browsing shows sensors and binary sensors; search covers
every entity.

Long names scroll slowly on their row. Auto-rotate flips pages every 8
seconds by default when you pick more than six sensors.

## Troubleshooting

- **Phone page looks unstyled or blank:** make sure
  `plugin/vendor/gm-plugin-web-sdk.esm.js` exists. Open the "Diagnostics"
  box at the bottom of the page for logs.
- **Nothing on the glasses:** the GM Web Bridge glasses plugin must be
  selected in Plugin Studio and running. Display calls can fail for about
  a second after start; the plugin retries.
- **Glasses fall back to plain text for a while:** that happens when the phone
  app was backgrounded. It retries the bitmap card and repaints when you come
  back.

## Known gaps

- Tested on a real phone and glasses by one person. Button **double click**
  delivery from the glasses hasn't been confirmed beyond the SDK docs.
- Room/device grouping uses Home Assistant's registry commands
  (`config/area_registry/list` and friends). If groups show up as plain
  types on an admin token, that's the first thing to check.
- Bluetooth is the bottleneck: a full card takes about 2 seconds, and a
  scrolling name about 1 second per step.
- Subscribes to all `state_changed` events and filters on the phone. Fine for
  a normal install.
- The glasses card is 528x308, not full-bleed.

## For maintainers

The Content-Security-Policy is kept as a comment in `plugin/index.html`
rather than a live meta tag, because the phone host ignores or conflicts with
inline policies. Restore it before submitting to a store.

## License

[PolyForm Noncommercial 1.0.0](https://polyformproject.org/licenses/noncommercial/1.0.0)
(see `LICENSE`). You can use, copy and modify it for any noncommercial
purpose, including personal use and use by charities, schools and public
bodies. Commercial use, including selling it, is not permitted. If you want
to use it commercially, ask first.

This is source-available, not an OSI "open source" license. Versions published
before this license change were released under GPL-3.0.

Space Mono fonts are included under their own license in
`plugin/assets/fonts/`. MemoMind's SDK file is not included and is covered by
MemoMind's own terms.
