# Provider logos

These SVG files are copied from [cc-switch](https://github.com/farion1231/cc-switch)'s
`src/icons/extracted` (MIT License, derived from `@lobehub/icons`), alongside
brand marks already vendored in `../agent-icons/`. They identify the upstream
provider on cards, detail dialogs, and the add-provider sheet; the marks
themselves remain the trademarks of their respective owners.

`src/lib/provider-icons.ts` resolves a provider (by preset/subscription id,
`base_url` host/port, or normalized name tokens) to these files. Logos ending
in `-color` render as pictures (`<img>`); every other SVG renders as a one-tone
CSS mask (`bg-current`) so it adapts automatically to light and dark themes.
